import * as cdk from "aws-cdk-lib";
import * as cxschema from "aws-cdk-lib/cloud-assembly-schema";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";

/**
 * One zone of the network: its availability zone's letter and its two /20s. Production's layout
 * (the account's default VPC vpc-14d40371 and the three private /20s added to it by hand), in
 * production's zone order (b, c, a): the published subnet lists, and every consumer, pair subnets
 * with zones by this index. Every environment uses the same layout: each runs in its own account,
 * so the ranges never meet.
 */
export const productNetworkZones = [
  { zone: "b", publicCidr: "172.31.32.0/20", privateCidr: "172.31.48.0/20" },
  { zone: "c", publicCidr: "172.31.0.0/20", privateCidr: "172.31.80.0/20" },
  { zone: "a", publicCidr: "172.31.16.0/20", privateCidr: "172.31.96.0/20" },
] as const;

export const productNetworkCidr = "172.31.0.0/16";

/**
 * The SSM parameters a ProductNetwork publishes itself in, and `ProductNetwork.lookupVpc` reads.
 * `natGatewayPublicIps` holds the addresses customers allowlist; quriobot-api serves them.
 */
export const productNetworkParameters = {
  vpcId: "/deployment/network/vpcId",
  availabilityZones: "/deployment/network/availabilityZones",
  publicSubnetIds: "/deployment/network/publicSubnetIds",
  publicRouteTableId: "/deployment/network/publicRouteTableId",
  privateSubnetIds: "/deployment/network/privateSubnetIds",
  privateRouteTableIds: "/deployment/network/privateRouteTableIds",
  natGatewayPublicIps: "/deployment/network/natGatewayPublicIps",
} as const;

export interface ProductNetworkProps {
  /** The prefix of the resources' Name tags. */
  readonly name: string;
  /**
   * What a stack operation that drops the network does with it. RETAIN where its addresses are
   * published (production): customers allowlist them, so they are never released by a deploy.
   */
  readonly removalPolicy: cdk.RemovalPolicy;
}

/**
 * The network of Quriobot and Hugo (QB-4497), the same in every environment: a VPC with a public
 * and a private subnet in each of three zones, and in each zone a NAT gateway with its own Elastic
 * IP, which the zone's private subnet leaves through. Outbound traffic of anything in the private
 * subnets therefore comes from three fixed addresses (`natGatewayPublicIps`), and each zone keeps
 * its way out when another zone fails. An S3 gateway endpoint keeps S3 traffic off the gateways,
 * and an SQS interface endpoint the workers' queue traffic, about half of what the gateways carried.
 *
 * Declared as L1 resources with fixed logical ids, so an existing network can be adopted by
 * `cdk import` (production's was made by hand) and a refactor never replaces it.
 */
export class ProductNetwork extends Construct {
  /**
   * The published network, declared from its parameters at synth: every id is a literal in the
   * template, never a cross-stack reference. CloudFormation treats a literal that becomes an
   * import of the same value as a change, and on a create-only property (a security group's
   * VpcId, a domain's subnets) that is a replacement (checked with a change set, QB-4497). The
   * private subnets carry the label "isolated", which the database proxy, the cache and the search
   * domain select them by; a VPC lookup in a service stack sees them as Private.
   *
   * In a new account the parameters exist only once the network's stack has deployed. Until then
   * the CLI's failed lookup becomes an error on the reading stack, which refuses that stack's
   * deploy and is never cached in `cdk.context.json`; the network's stack deploys on its own first.
   */
  static lookupVpc(scope: Construct, id: string): ec2.IVpc {
    // StringParameter.valueFromLookup's own call, with a stand-in per zone for the lists: when
    // only some lookups fail, the lists still pair, so the error lands on this stack instead of
    // failing the whole app. Required (no default), so a failed lookup is never cached.
    const value = (name: string, dummyValue = `dummy-value-for-${name}`): string =>
      cdk.ContextProvider.getValue(scope, {
        provider: cxschema.ContextProvider.SSM_PARAMETER_PROVIDER,
        props: { parameterName: name },
        dummyValue,
        mustExist: true,
      }).value;
    const list = (name: string) =>
      value(name, productNetworkZones.map(({ zone }) => `dummy-value-for-${name}-${zone}`).join(",")).split(",");
    const publicSubnetIds = list(productNetworkParameters.publicSubnetIds);
    const publicRouteTableId = value(productNetworkParameters.publicRouteTableId);
    return ec2.Vpc.fromVpcAttributes(scope, id, {
      vpcId: value(productNetworkParameters.vpcId),
      availabilityZones: list(productNetworkParameters.availabilityZones),
      vpcCidrBlock: productNetworkCidr,
      publicSubnetIds,
      publicSubnetRouteTableIds: publicSubnetIds.map(() => publicRouteTableId),
      isolatedSubnetIds: list(productNetworkParameters.privateSubnetIds),
      isolatedSubnetRouteTableIds: list(productNetworkParameters.privateRouteTableIds),
    });
  }

  readonly vpcId: string;
  readonly vpcCidrBlock: string;
  /** In `productNetworkZones` order, as the subnet lists below. */
  readonly availabilityZones: string[];
  readonly publicSubnetIds: string[];
  readonly publicRouteTableId: string;
  readonly privateSubnetIds: string[];
  readonly privateRouteTableIds: string[];
  /** The Elastic IPs every outbound connection from the private subnets leaves from. */
  readonly natGatewayPublicIps: string[];

  constructor(scope: Construct, id: string, props: ProductNetworkProps) {
    super(scope, id);
    const region = cdk.Stack.of(this).region;
    if (cdk.Token.isUnresolved(region)) {
      throw new Error("ProductNetwork needs a stack with a concrete region: its zones are named from it");
    }
    // Every resource keeps the same logical id whatever the construct's path, which an import's
    // resource mapping and any later refactor rely on.
    const pin = <T extends cdk.CfnResource>(resource: T, logicalId: string): T => {
      resource.overrideLogicalId(`Network${logicalId}`);
      resource.applyRemovalPolicy(props.removalPolicy);
      return resource;
    };
    // The zones are named on purpose (production's subnets live in them, and the published subnet
    // lists pair with them by index), as the stack itself acknowledges for its own literal zones.
    // Validations came with aws-cdk-lib 2.275; older consumers have no such check to silence.
    if ("Validations" in cdk) {
      cdk.Validations.of(this).acknowledge({ id: "CloudFormation-Validate::W3010", reason: "zones fixed by the adopted network" });
    }
    const named = (suffix: string) => [{ key: "Name", value: `${props.name}-${suffix}` }];

    const vpc = pin(
      new ec2.CfnVPC(this, "Vpc", {
        cidrBlock: productNetworkCidr,
        enableDnsSupport: true,
        enableDnsHostnames: true,
        instanceTenancy: "default",
        tags: named("vpc"),
      }),
      "Vpc",
    );
    const internetGateway = pin(new ec2.CfnInternetGateway(this, "InternetGateway", { tags: named("igw") }), "InternetGateway");
    const attachment = pin(
      new ec2.CfnVPCGatewayAttachment(this, "InternetGatewayAttachment", {
        vpcId: vpc.ref,
        internetGatewayId: internetGateway.ref,
      }),
      "InternetGatewayAttachment",
    );
    const publicRouteTable = pin(
      new ec2.CfnRouteTable(this, "PublicRouteTable", { vpcId: vpc.ref, tags: named("public") }),
      "PublicRouteTable",
    );
    const internetRoute = pin(
      new ec2.CfnRoute(this, "PublicInternetRoute", {
        routeTableId: publicRouteTable.ref,
        destinationCidrBlock: "0.0.0.0/0",
        gatewayId: internetGateway.ref,
      }),
      "PublicInternetRoute",
    );
    internetRoute.addResourceDependency(attachment);

    this.availabilityZones = [];
    this.publicSubnetIds = [];
    this.privateSubnetIds = [];
    this.privateRouteTableIds = [];
    this.natGatewayPublicIps = [];
    for (const { zone, publicCidr, privateCidr } of productNetworkZones) {
      const Z = zone.toUpperCase();
      const availabilityZone = `${region}${zone}`;
      const publicSubnet = pin(
        new ec2.CfnSubnet(this, `PublicSubnet${Z}`, {
          vpcId: vpc.ref,
          availabilityZone,
          cidrBlock: publicCidr,
          mapPublicIpOnLaunch: true,
          tags: named(`public-${zone}`),
        }),
        `PublicSubnet${Z}`,
      );
      pin(
        new ec2.CfnSubnetRouteTableAssociation(this, `PublicSubnet${Z}RouteTableAssociation`, {
          subnetId: publicSubnet.ref,
          routeTableId: publicRouteTable.ref,
        }),
        `PublicSubnet${Z}RouteTableAssociation`,
      );
      const address = pin(
        new ec2.CfnEIP(this, `NatAddress${Z}`, {
          domain: "vpc",
          // A published address: releasing it breaks every customer's allowlist.
          tags: [...named(`nat-${zone}`), { key: "do-not-release", value: "true" }],
        }),
        `NatAddress${Z}`,
      );
      const natGateway = pin(
        new ec2.CfnNatGateway(this, `NatGateway${Z}`, {
          subnetId: publicSubnet.ref,
          allocationId: address.attrAllocationId,
          connectivityType: "public",
          tags: [...named(`nat-${zone}`), { key: "do-not-release", value: "true" }],
        }),
        `NatGateway${Z}`,
      );
      natGateway.addResourceDependency(attachment);
      const privateSubnet = pin(
        new ec2.CfnSubnet(this, `PrivateSubnet${Z}`, {
          vpcId: vpc.ref,
          availabilityZone,
          cidrBlock: privateCidr,
          mapPublicIpOnLaunch: false,
          tags: named(`private-${zone}`),
        }),
        `PrivateSubnet${Z}`,
      );
      const privateRouteTable = pin(
        new ec2.CfnRouteTable(this, `PrivateRouteTable${Z}`, { vpcId: vpc.ref, tags: named(`private-${zone}`) }),
        `PrivateRouteTable${Z}`,
      );
      pin(
        new ec2.CfnRoute(this, `PrivateNatRoute${Z}`, {
          routeTableId: privateRouteTable.ref,
          destinationCidrBlock: "0.0.0.0/0",
          natGatewayId: natGateway.ref,
        }),
        `PrivateNatRoute${Z}`,
      );
      pin(
        new ec2.CfnSubnetRouteTableAssociation(this, `PrivateSubnet${Z}RouteTableAssociation`, {
          subnetId: privateSubnet.ref,
          routeTableId: privateRouteTable.ref,
        }),
        `PrivateSubnet${Z}RouteTableAssociation`,
      );
      this.availabilityZones.push(availabilityZone);
      this.publicSubnetIds.push(publicSubnet.ref);
      this.privateSubnetIds.push(privateSubnet.ref);
      this.privateRouteTableIds.push(privateRouteTable.ref);
      // An EIP's Ref is its public address.
      this.natGatewayPublicIps.push(address.ref);
    }

    pin(
      new ec2.CfnVPCEndpoint(this, "S3Endpoint", {
        vpcId: vpc.ref,
        serviceName: `com.amazonaws.${region}.s3`,
        vpcEndpointType: "Gateway",
        routeTableIds: this.privateRouteTableIds,
      }),
      "S3Endpoint",
    );

    // SQS through the network instead of the gateways (QB-4497): the workers' polling was ~48% of
    // the gateways' bytes, at $0.048/GB there against $0.01/GB here. Private DNS answers
    // sqs.<region>.amazonaws.com, every queue URL's host, with the endpoint's addresses in each
    // zone; the legacy <region>.queue.amazonaws.com is not covered and still leaves by the gateways.
    const sqsSecurityGroup = pin(
      new ec2.CfnSecurityGroup(this, "SqsEndpointSecurityGroup", {
        vpcId: vpc.ref,
        groupDescription: "SQS endpoint: HTTPS from the network",
        securityGroupIngress: [
          { ipProtocol: "tcp", fromPort: 443, toPort: 443, cidrIp: productNetworkCidr, description: "HTTPS from the network" },
        ],
        // The endpoint only answers, so nothing leaves it: CDK's own rule for "no outbound", as a
        // group without one is given allow-all.
        securityGroupEgress: [
          { ipProtocol: "icmp", fromPort: 252, toPort: 86, cidrIp: "255.255.255.255/32", description: "Disallow all traffic" },
        ],
        tags: named("sqs-endpoint"),
      }),
      "SqsEndpointSecurityGroup",
    );
    pin(
      new ec2.CfnVPCEndpoint(this, "SqsEndpoint", {
        vpcId: vpc.ref,
        serviceName: `com.amazonaws.${region}.sqs`,
        vpcEndpointType: "Interface",
        privateDnsEnabled: true,
        subnetIds: this.privateSubnetIds,
        securityGroupIds: [sqsSecurityGroup.attrGroupId],
      }),
      "SqsEndpoint",
    );

    this.vpcId = vpc.ref;
    const published: Record<keyof typeof productNetworkParameters, string | string[]> = {
      vpcId: vpc.ref,
      availabilityZones: this.availabilityZones,
      publicSubnetIds: this.publicSubnetIds,
      publicRouteTableId: publicRouteTable.ref,
      privateSubnetIds: this.privateSubnetIds,
      privateRouteTableIds: this.privateRouteTableIds,
      natGatewayPublicIps: this.natGatewayPublicIps,
    };
    for (const [key, value] of Object.entries(published) as [keyof typeof productNetworkParameters, string | string[]][]) {
      const parameterName = productNetworkParameters[key];
      const parameter =
        typeof value === "string"
          ? new ssm.StringParameter(this, `${key}Parameter`, { parameterName, stringValue: value })
          : new ssm.StringListParameter(this, `${key}Parameter`, { parameterName, stringListValue: value });
      // Pinned and kept like the rest: quriobot-api's tasks read the addresses at start.
      pin(parameter.node.defaultChild as ssm.CfnParameter, `${key[0].toUpperCase()}${key.slice(1)}Parameter`);
    }
    // The literal, not the VPC's attribute: a consumer's rule on it needs no cross-stack reference.
    this.vpcCidrBlock = productNetworkCidr;
    this.publicRouteTableId = publicRouteTable.ref;
  }
}
