# @hugo-events/cdk-constructs

AWS CDK constructs shared by Quriobot's and Hugo's infrastructure (`quriobot-infrastructure`,
`hugo-infrastructure`, and the `development` repository's developer stacks). Released as a tarball
on each `v*` tag's GitHub release.

## Constructs

### `TransloaditCredential` (QB-4147)

A Transloadit template credential that holds a key CloudFormation makes: an IAM user that may only
store into the bucket, its access key (`keySerial`, bump to rotate), the key's secret in Secrets
Manager, and a custom resource that writes the key into the credential through Transloadit's
Node SDK. It lists the credentials, updates the one with the name by its id, creates it if there is
none, and refuses when two share the name. A refused write, or a missing or malformed API secret,
fails the deploy.

```ts
import { TransloaditCredential } from "@hugo-events/cdk-constructs";

new TransloaditCredential(this, "MediaCredential", {
  credentialName: "quriobot-media-production",
  bucket: mediaBucket,
  apiSecret: secretsmanager.Secret.fromSecretNameV2(this, "TransloaditApi", "quriobot/transloadit-api"),
  userName: "quriobot-media-transloadit",
});
```

`apiSecret` holds a Transloadit Auth Key with the `template_credentials:read` and `:write` scopes, as
JSON `{"TRANSLOADIT_AUTH_KEY": "…", "TRANSLOADIT_AUTH_SECRET": "…"}`, filled by hand.
`deleteWithStack: true` removes the credential from Transloadit with the stack (a developer's);
by default it stays, as templates in use rely on it. A stack's credentials share one provider
(`TransloaditCredentialProvider.of(stack)`), whose `handler` takes grants a credential cannot make
itself, such as a cross-account secret's KMS key.

The handler is bundled with its dependencies when the package is built
(`lib/transloadit-credential/handler/index.mjs`), so a consumer needs neither esbuild nor the SDK.

### `ProductNetwork` (QB-4497)

The network of Quriobot and Hugo, the same in every environment: a VPC (172.31.0.0/16) with a public
and a private /20 in each of three zones (production's layout, in its zone order b, c, a), and in
each zone a NAT gateway with its own Elastic IP that the zone's private subnet leaves through. So
everything in the private subnets reaches the internet from three fixed addresses
(`natGatewayPublicIps`, published to customers for their allowlists), and each zone keeps its way
out when another fails. An S3 gateway endpoint on the private tables keeps S3 traffic off the
gateways, and an SQS interface endpoint in the private subnets (private DNS, HTTPS from the network
only) keeps queue traffic off them: `sqs.<region>.amazonaws.com` resolves to it inside the network.
The legacy `<region>.queue.amazonaws.com` name is not covered by private DNS and still leaves
through the gateways, so queue URLs use the `sqs.` host.

It publishes its ids in SSM parameters (`productNetworkParameters`, under `/deployment/network/`),
and every stack that uses the network, the network's own app included, declares it from them with
`ProductNetwork.lookupVpc`. The ids are then written out in those templates: a reference to the
network's resources would make CloudFormation replace any existing resource whose create-only
property (a security group's VPC, a domain's subnets) names them, even within one stack.

```ts
import { ProductNetwork } from "@hugo-events/cdk-constructs";

// In the network's own stack:
new ProductNetwork(networkStack, "Network", { name: "platform", removalPolicy: cdk.RemovalPolicy.RETAIN });

// Wherever it is used:
const vpc = ProductNetwork.lookupVpc(this, "VPC"); // private subnets are its isolatedSubnets
```

Its resources are L1s with fixed logical ids (`Network…`), whatever the construct's id, so a network
made by hand can be adopted by `cdk import` and a refactor never replaces one. The stack needs a
concrete region: the zones are named from it.

In a new account the parameters exist only after the network's stack has deployed. Until then
each stack that reads them carries the CLI's lookup error, which refuses that stack's deploy and is
never cached in `cdk.context.json`: deploy the network's stack on its own first
(`cdk deploy <its stack>`), then the rest.

## Installing

Each version is the `npm pack` tarball attached to its GitHub release. The repository is public,
so installing needs no token:

```sh
npm install https://github.com/hugo-events/cdk-constructs/releases/download/v1.2.0/hugo-events-cdk-constructs-1.2.0.tgz
```

The lockfile pins the tarball's integrity. To upgrade, install the next release's URL.

## Releasing

Run `npm version <x.y.z> --no-git-tag-version` (it updates package.json and package-lock.json),
update the README's example URL, merge, then tag that commit `v<version>` and push the tag. The
Release workflow (release.yaml) checks the tag is on master and matches `package.json`, tests and
packs with a read-only token, then attaches the tarball to the tag's release.

## Developing

`npm test` builds, bundles the handlers, type-checks and runs jest, including a test that runs the
bundle in Node.
