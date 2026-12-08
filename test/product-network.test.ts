import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { ProductNetwork } from "../src/product-network";

// QB-4497: one network for every environment of Quriobot and Hugo, its outbound traffic leaving
// from a fixed address per zone that customers allowlist.
function networkWith(removalPolicy: cdk.RemovalPolicy) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Stack", { env: { account: "111111111111", region: "eu-west-1" } });
  const network = new ProductNetwork(stack, "Network", { name: "test", removalPolicy });
  return { stack, network, template: Template.fromStack(stack) };
}

// Production's live layout (describe-vpcs / describe-subnets, 2026-12-08), written out here and not
// read from the construct's table: CidrBlock and AvailabilityZone are create-only, so a wrong value
// would replace an adopted subnet, and a test reading the same table would never see it.
const production = [
  { zone: "b", Z: "B", publicCidr: "172.31.32.0/20", privateCidr: "172.31.48.0/20" },
  { zone: "c", Z: "C", publicCidr: "172.31.0.0/20", privateCidr: "172.31.80.0/20" },
  { zone: "a", Z: "A", publicCidr: "172.31.16.0/20", privateCidr: "172.31.96.0/20" },
];
const perZone = [
  "PublicSubnet", "PublicSubnet%RouteTableAssociation", "NatAddress", "NatGateway",
  "PrivateSubnet", "PrivateRouteTable", "PrivateNatRoute", "PrivateSubnet%RouteTableAssociation",
];

describe("ProductNetwork", () => {
  const { stack, network, template } = networkWith(cdk.RemovalPolicy.RETAIN);
  const resolve = (v: string) => stack.resolve(v);

  test("production's layout: a /16 and a public and private /20 in each zone, in zone order b, c, a", () => {
    const [vpcResource] = Object.values(template.findResources("AWS::EC2::VPC"));
    const { Tags, ...vpcProperties } = vpcResource.Properties;
    // Exactly: InstanceTenancy is conditionally create-only, and any added property would be a
    // change to the adopted VPC.
    expect(vpcProperties).toEqual({
      CidrBlock: "172.31.0.0/16",
      EnableDnsSupport: true,
      EnableDnsHostnames: true,
      InstanceTenancy: "default",
    });
    expect(network.availabilityZones).toEqual(["eu-west-1b", "eu-west-1c", "eu-west-1a"]);
    const subnets = template.findResources("AWS::EC2::Subnet");
    expect(Object.keys(subnets)).toHaveLength(6);
    for (const { zone, Z, publicCidr, privateCidr } of production) {
      expect(subnets[`NetworkPublicSubnet${Z}`].Properties).toMatchObject({
        AvailabilityZone: `eu-west-1${zone}`,
        CidrBlock: publicCidr,
        MapPublicIpOnLaunch: true,
      });
      expect(subnets[`NetworkPrivateSubnet${Z}`].Properties).toMatchObject({
        AvailabilityZone: `eu-west-1${zone}`,
        CidrBlock: privateCidr,
        MapPublicIpOnLaunch: false,
      });
    }
  });

  test("each zone's private subnet leaves through its own zone's gateway, which sits in that zone's public subnet", () => {
    const gateways = template.findResources("AWS::EC2::NatGateway");
    expect(Object.keys(gateways)).toHaveLength(3);
    const routes = template.findResources("AWS::EC2::Route");
    const associations = template.findResources("AWS::EC2::SubnetRouteTableAssociation");
    for (const { Z } of production) {
      expect(gateways[`NetworkNatGateway${Z}`].DependsOn).toEqual(["NetworkInternetGatewayAttachment"]);
      expect(gateways[`NetworkNatGateway${Z}`].Properties).toMatchObject({
        SubnetId: { Ref: `NetworkPublicSubnet${Z}` },
        AllocationId: { "Fn::GetAtt": [`NetworkNatAddress${Z}`, "AllocationId"] },
        ConnectivityType: "public",
      });
      expect(routes[`NetworkPrivateNatRoute${Z}`].Properties).toEqual({
        RouteTableId: { Ref: `NetworkPrivateRouteTable${Z}` },
        DestinationCidrBlock: "0.0.0.0/0",
        NatGatewayId: { Ref: `NetworkNatGateway${Z}` },
      });
      expect(associations[`NetworkPrivateSubnet${Z}RouteTableAssociation`].Properties).toEqual({
        SubnetId: { Ref: `NetworkPrivateSubnet${Z}` },
        RouteTableId: { Ref: `NetworkPrivateRouteTable${Z}` },
      });
      expect(associations[`NetworkPublicSubnet${Z}RouteTableAssociation`].Properties).toEqual({
        SubnetId: { Ref: `NetworkPublicSubnet${Z}` },
        RouteTableId: { Ref: "NetworkPublicRouteTable" },
      });
    }
    // No two private subnets share a table.
    expect(new Set(network.privateRouteTableIds.map((id) => JSON.stringify(resolve(id)))).size).toBe(3);
  });

  test("the public table routes to the internet gateway once it is attached", () => {
    template.hasResource("AWS::EC2::Route", {
      Properties: { RouteTableId: { Ref: "NetworkPublicRouteTable" }, DestinationCidrBlock: "0.0.0.0/0", GatewayId: { Ref: "NetworkInternetGateway" } },
      DependsOn: ["NetworkInternetGatewayAttachment"],
    });
  });

  test("the S3 gateway endpoint serves the three private tables", () => {
    template.hasResourceProperties("AWS::EC2::VPCEndpoint", {
      ServiceName: "com.amazonaws.eu-west-1.s3",
      VpcEndpointType: "Gateway",
      RouteTableIds: production.map(({ Z }) => ({ Ref: `NetworkPrivateRouteTable${Z}` })),
    });
  });

  test("the published addresses are the three gateways' Elastic IPs, tagged against release", () => {
    expect(network.natGatewayPublicIps.map(resolve)).toEqual(production.map(({ Z }) => ({ Ref: `NetworkNatAddress${Z}` })));
    template.resourcePropertiesCountIs(
      "AWS::EC2::EIP",
      { Domain: "vpc", Tags: Match.arrayWith([{ Key: "do-not-release", Value: "true" }]) },
      3,
    );
    template.resourcePropertiesCountIs(
      "AWS::EC2::NatGateway",
      { Tags: Match.arrayWith([{ Key: "do-not-release", Value: "true" }]) },
      3,
    );
  });

  test("its outputs name its own resources, the subnet lists paired with the zones by index", () => {
    expect(resolve(network.vpcId)).toEqual({ Ref: "NetworkVpc" });
    expect(network.vpcCidrBlock).toBe("172.31.0.0/16");
    expect(resolve(network.publicRouteTableId)).toEqual({ Ref: "NetworkPublicRouteTable" });
    expect(network.publicSubnetIds.map(resolve)).toEqual(production.map(({ Z }) => ({ Ref: `NetworkPublicSubnet${Z}` })));
    expect(network.privateSubnetIds.map(resolve)).toEqual(production.map(({ Z }) => ({ Ref: `NetworkPrivateSubnet${Z}` })));
    expect(network.privateRouteTableIds.map(resolve)).toEqual(production.map(({ Z }) => ({ Ref: `NetworkPrivateRouteTable${Z}` })));
    expect(network.availabilityZones).toEqual(production.map(({ zone }) => `eu-west-1${zone}`));
  });

  test("the removal policy given applies to every resource: retained where addresses are published", () => {
    for (const resource of Object.values(template.toJSON().Resources as Record<string, any>)) {
      expect(resource.DeletionPolicy).toBe("Retain");
      expect(resource.UpdateReplacePolicy).toBe("Retain");
    }
    const destroyed = networkWith(cdk.RemovalPolicy.DESTROY).template.toJSON().Resources as Record<string, any>;
    for (const resource of Object.values(destroyed)) {
      expect(resource.DeletionPolicy).toBe("Delete");
    }
  });

  test("logical ids are exactly these, whatever the construct's id: an adopted network's mapping depends on them", () => {
    const expected = [
      "NetworkVpc", "NetworkInternetGateway", "NetworkInternetGatewayAttachment",
      "NetworkPublicRouteTable", "NetworkPublicInternetRoute", "NetworkS3Endpoint",
      ...production.flatMap(({ Z }) => perZone.map((id) => `Network${id.includes("%") ? id.replace("%", Z) : id + Z}`)),
    ].sort();
    expect(Object.keys(template.toJSON().Resources).sort()).toEqual(expected);
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "Other", { env: { account: "111111111111", region: "eu-west-1" } });
    new ProductNetwork(stack, "SomethingElse", { name: "x", removalPolicy: cdk.RemovalPolicy.RETAIN });
    expect(Object.keys(Template.fromStack(stack).toJSON().Resources).sort()).toEqual(Object.keys(template.toJSON().Resources).sort());
  });

  test("an environment-agnostic stack is refused: the zones are named from the region", () => {
    const stack = new cdk.Stack(new cdk.App(), "Agnostic");
    expect(() => new ProductNetwork(stack, "Network", { name: "x", removalPolicy: cdk.RemovalPolicy.RETAIN })).toThrow(/concrete region/);
  });
});
