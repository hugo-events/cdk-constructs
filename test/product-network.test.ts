import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Annotations, Match, Template } from "aws-cdk-lib/assertions";
import { ProductNetwork, productNetworkParameters } from "../src/product-network";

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

const networkResources = (template: Template) => template.toJSON().Resources as Record<string, any>;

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

  test("an SQS interface endpoint with private DNS in the three private subnets, reachable from the network on 443 only", () => {
    const endpoints = Object.values(template.findResources("AWS::EC2::VPCEndpoint", { Properties: { VpcEndpointType: "Interface" } }));
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0].Properties).toEqual({
      VpcId: { Ref: "NetworkVpc" },
      ServiceName: "com.amazonaws.eu-west-1.sqs",
      VpcEndpointType: "Interface",
      // Private DNS makes sqs.eu-west-1.amazonaws.com, the host of every queue URL we use, resolve
      // to the endpoint inside the network.
      PrivateDnsEnabled: true,
      SubnetIds: production.map(({ Z }) => ({ Ref: `NetworkPrivateSubnet${Z}` })),
      SecurityGroupIds: [{ "Fn::GetAtt": ["NetworkSqsEndpointSecurityGroup", "GroupId"] }],
    });
    const groups = template.findResources("AWS::EC2::SecurityGroup");
    expect(Object.keys(groups)).toEqual(["NetworkSqsEndpointSecurityGroup"]);
    const group = groups.NetworkSqsEndpointSecurityGroup.Properties;
    expect(group.VpcId).toEqual({ Ref: "NetworkVpc" });
    expect(group.SecurityGroupIngress).toEqual([
      { IpProtocol: "tcp", FromPort: 443, ToPort: 443, CidrIp: "172.31.0.0/16", Description: expect.any(String) },
    ]);
    // The endpoint only answers: no rule lets anything out of it (CDK's own "no outbound" rule).
    expect(group.SecurityGroupEgress).toEqual([
      { IpProtocol: "icmp", FromPort: 252, ToPort: 86, CidrIp: "255.255.255.255/32", Description: expect.any(String) },
    ]);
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
    for (const resource of Object.values(networkResources(template))) {
      expect(resource.DeletionPolicy).toBe("Retain");
      expect(resource.UpdateReplacePolicy).toBe("Retain");
    }
    const destroyed = networkResources(networkWith(cdk.RemovalPolicy.DESTROY).template);
    for (const resource of Object.values(destroyed)) {
      expect(resource.DeletionPolicy).toBe("Delete");
    }
  });

  test("logical ids are exactly these, whatever the construct's id: an adopted network's mapping depends on them", () => {
    const expected = [
      "NetworkVpc", "NetworkInternetGateway", "NetworkInternetGatewayAttachment",
      "NetworkPublicRouteTable", "NetworkPublicInternetRoute", "NetworkS3Endpoint",
      "NetworkSqsEndpoint", "NetworkSqsEndpointSecurityGroup",
      ...["VpcId", "AvailabilityZones", "PublicSubnetIds", "PublicRouteTableId", "PrivateSubnetIds",
        "PrivateRouteTableIds", "NatGatewayPublicIps"].map((p) => `Network${p}Parameter`),
      ...production.flatMap(({ Z }) => perZone.map((id) => `Network${id.includes("%") ? id.replace("%", Z) : id + Z}`)),
    ].sort();
    expect(Object.keys(networkResources(template)).sort()).toEqual(expected);
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "Other", { env: { account: "111111111111", region: "eu-west-1" } });
    new ProductNetwork(stack, "SomethingElse", { name: "x", removalPolicy: cdk.RemovalPolicy.RETAIN });
    expect(Object.keys(networkResources(Template.fromStack(stack))).sort()).toEqual(expected);
  });

  test("an environment-agnostic stack is refused: the zones are named from the region", () => {
    const stack = new cdk.Stack(new cdk.App(), "Agnostic");
    expect(() => new ProductNetwork(stack, "Network", { name: "x", removalPolicy: cdk.RemovalPolicy.RETAIN })).toThrow(/concrete region/);
  });

  test("the parameter names are the ones quriobot-api and hugo-infrastructure read", () => {
    // Literal: another repo reads each name, so a rename here must fail a test, not production.
    expect(productNetworkParameters).toEqual({
      vpcId: "/deployment/network/vpcId",
      availabilityZones: "/deployment/network/availabilityZones",
      publicSubnetIds: "/deployment/network/publicSubnetIds",
      publicRouteTableId: "/deployment/network/publicRouteTableId",
      privateSubnetIds: "/deployment/network/privateSubnetIds",
      privateRouteTableIds: "/deployment/network/privateRouteTableIds",
      natGatewayPublicIps: "/deployment/network/natGatewayPublicIps",
    });
  });

  test("publishes itself in the parameters every other stack reads it from", () => {
    const refs = (id: string) => production.map(({ Z }) => ({ Ref: `Network${id}${Z}` }));
    const list = (value: unknown) => ({ Type: "StringList", Value: value });
    const string = (value: unknown) => ({ Type: "String", Value: value });
    const expected: Record<string, unknown> = {
      [productNetworkParameters.vpcId]: string({ Ref: "NetworkVpc" }),
      [productNetworkParameters.availabilityZones]: list("eu-west-1b,eu-west-1c,eu-west-1a"),
      [productNetworkParameters.publicSubnetIds]: list({ "Fn::Join": [",", refs("PublicSubnet")] }),
      [productNetworkParameters.publicRouteTableId]: string({ Ref: "NetworkPublicRouteTable" }),
      [productNetworkParameters.privateSubnetIds]: list({ "Fn::Join": [",", refs("PrivateSubnet")] }),
      [productNetworkParameters.privateRouteTableIds]: list({ "Fn::Join": [",", refs("PrivateRouteTable")] }),
      [productNetworkParameters.natGatewayPublicIps]: list({ "Fn::Join": [",", refs("NatAddress")] }),
    };
    const published = Object.fromEntries(
      Object.values(template.findResources("AWS::SSM::Parameter")).map((r) => [
        r.Properties.Name,
        { Type: r.Properties.Type, Value: r.Properties.Value },
      ]),
    );
    expect(published).toEqual(expected);
  });
});

// Every stack that uses the network reads it from the published parameters at synth, so its
// template holds the ids themselves: a reference to the network's resources, even within one
// stack, would replace any adopted resource whose create-only property names the VPC or a subnet
// (a change set shows it, QB-4497).
describe("ProductNetwork.lookupVpc", () => {
  const env = { account: "111111111111", region: "eu-west-1" };
  const published: Record<string, string> = {
    [productNetworkParameters.vpcId]: "vpc-1",
    [productNetworkParameters.availabilityZones]: "eu-west-1b,eu-west-1c,eu-west-1a",
    [productNetworkParameters.publicSubnetIds]: "subnet-pb,subnet-pc,subnet-pa",
    [productNetworkParameters.publicRouteTableId]: "rtb-p",
    [productNetworkParameters.privateSubnetIds]: "subnet-qb,subnet-qc,subnet-qa",
    [productNetworkParameters.privateRouteTableIds]: "rtb-qb,rtb-qc,rtb-qa",
  };
  const lookup = (values: Record<string, string>) => {
    const context = Object.fromEntries(
      Object.entries(values).map(([name, value]) => [`ssm:account=${env.account}:parameterName=${name}:region=${env.region}`, value]),
    );
    const stack = new cdk.Stack(new cdk.App({ context }), "Reader", { env });
    return { stack, vpc: ProductNetwork.lookupVpc(stack, "Vpc") };
  };

  test("declares the published network with its ids written out, each subnet in its zone and on its table", () => {
    const { stack, vpc } = lookup(published);
    expect(vpc.vpcId).toBe("vpc-1");
    expect(vpc.vpcCidrBlock).toBe("172.31.0.0/16");
    const rows = (subnets: ec2.ISubnet[]) => subnets.map((s) => [s.subnetId, s.availabilityZone, s.routeTable.routeTableId]);
    expect(rows(vpc.publicSubnets)).toEqual([
      ["subnet-pb", "eu-west-1b", "rtb-p"], ["subnet-pc", "eu-west-1c", "rtb-p"], ["subnet-pa", "eu-west-1a", "rtb-p"],
    ]);
    expect(rows(vpc.isolatedSubnets)).toEqual([
      ["subnet-qb", "eu-west-1b", "rtb-qb"], ["subnet-qc", "eu-west-1c", "rtb-qc"], ["subnet-qa", "eu-west-1a", "rtb-qa"],
    ]);
    Annotations.fromStack(stack).hasNoError("*", Match.anyValue());
  });

  test("every lookup is required, so the CLI never caches a stand-in for a missing parameter", () => {
    const app = new cdk.App();
    ProductNetwork.lookupVpc(new cdk.Stack(app, "Reader", { env }), "Vpc");
    const missing = app.synth().manifest.missing ?? [];
    const props = missing.map((m) => m.props as { parameterName?: string; ignoreErrorOnMissingContext?: boolean });
    expect(props.map((p) => [p.parameterName, p.ignoreErrorOnMissingContext]).sort()).toEqual(
      Object.values(productNetworkParameters)
        .filter((name) => name !== productNetworkParameters.natGatewayPublicIps)
        .map((name) => [name, false])
        .sort(),
    );
  });

  test("a failed lookup (the network not yet published) is an error on the reading stack alone", () => {
    // What the CLI puts in the context when a lookup fails: transient, so never saved.
    const failed = { $providerError: "SSM parameter not available", $dontSaveContext: true };
    const { stack } = lookup({ ...published, [productNetworkParameters.privateRouteTableIds]: failed as unknown as string });
    Annotations.fromStack(stack).hasError("*", Match.stringLikeRegexp("SSM parameter not available"));
  });
});
