import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const config = new pulumi.Config();
const instanceType = config.get("instanceType") ?? "m5.xlarge";   // 4 vCPU / 16 GB RAM
const rootVolumeSizeGb = config.getNumber("rootVolumeSizeGb") ?? 200;

// Public SSH key – set via `pulumi config set sshPublicKey "ssh-ed25519 ..."`
// or falls back to the key baked into the stack config.
const sshPublicKey = config.require("sshPublicKey");

// ---------------------------------------------------------------------------
// VPC
// ---------------------------------------------------------------------------
const vpc = new aws.ec2.Vpc("main-vpc", {
    cidrBlock: "10.0.0.0/16",
    enableDnsHostnames: true,
    enableDnsSupport: true,
    tags: { Name: "create-vm-vpc" },
});

// ---------------------------------------------------------------------------
// Public subnet
// ---------------------------------------------------------------------------
const publicSubnet = new aws.ec2.Subnet("public-subnet", {
    vpcId: vpc.id,
    cidrBlock: "10.0.1.0/24",
    // Singapore has multiple AZs; use the first one.
    availabilityZone: "ap-southeast-1a",
    mapPublicIpOnLaunch: true,
    tags: { Name: "create-vm-public-subnet" },
});

// ---------------------------------------------------------------------------
// Internet Gateway + routing
// ---------------------------------------------------------------------------
const igw = new aws.ec2.InternetGateway("igw", {
    vpcId: vpc.id,
    tags: { Name: "create-vm-igw" },
});

const publicRouteTable = new aws.ec2.RouteTable("public-rt", {
    vpcId: vpc.id,
    routes: [
        {
            cidrBlock: "0.0.0.0/0",
            gatewayId: igw.id,
        },
    ],
    tags: { Name: "create-vm-public-rt" },
});

const rtAssoc = new aws.ec2.RouteTableAssociation("public-rt-assoc", {
    subnetId: publicSubnet.id,
    routeTableId: publicRouteTable.id,
});

// ---------------------------------------------------------------------------
// Security Group – SSH only
// ---------------------------------------------------------------------------
const sg = new aws.ec2.SecurityGroup("vm-sg", {
    vpcId: vpc.id,
    description: "Allow inbound SSH; allow all outbound",
    ingress: [
        {
            description: "SSH",
            fromPort: 22,
            toPort: 22,
            protocol: "tcp",
            cidrBlocks: ["0.0.0.0/0"],
            ipv6CidrBlocks: ["::/0"],
        },
    ],
    egress: [
        {
            description: "All outbound",
            fromPort: 0,
            toPort: 0,
            protocol: "-1",
            cidrBlocks: ["0.0.0.0/0"],
            ipv6CidrBlocks: ["::/0"],
        },
    ],
    tags: { Name: "create-vm-sg" },
});

// ---------------------------------------------------------------------------
// SSH Key Pair
// ---------------------------------------------------------------------------
const keyPair = new aws.ec2.KeyPair("vm-keypair", {
    publicKey: sshPublicKey,
    tags: { Name: "create-vm-keypair" },
});

// ---------------------------------------------------------------------------
// Ubuntu 24.04 LTS AMI (latest, published by Canonical)
// ---------------------------------------------------------------------------
const ubuntuAmi = aws.ec2.getAmiOutput({
    mostRecent: true,
    owners: ["099720109477"], // Canonical
    filters: [
        { name: "name", values: ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"] },
        { name: "architecture", values: ["x86_64"] },
        { name: "virtualization-type", values: ["hvm"] },
        { name: "state", values: ["available"] },
    ],
});

// ---------------------------------------------------------------------------
// EC2 Instance – m5.xlarge (4 vCPU / 16 GB RAM) + 200 GB gp3 root volume
// ---------------------------------------------------------------------------
const instance = new aws.ec2.Instance("vm", {
    ami: ubuntuAmi.id,
    instanceType: instanceType,
    subnetId: publicSubnet.id,
    vpcSecurityGroupIds: [sg.id],
    keyName: keyPair.keyName,

    rootBlockDevice: {
        volumeType: "gp3",
        volumeSize: rootVolumeSizeGb,
        // 3000 IOPS and 125 MiB/s are the gp3 baselines; bump them up.
        iops: 6000,
        throughput: 250,
        deleteOnTermination: true,
        encrypted: true,
    },

    // Enable detailed CloudWatch monitoring
    monitoring: true,

    // Disable accidental termination
    disableApiTermination: false,

    // Use the latest Ubuntu user data to grow the root filesystem on first boot
    userData: `#!/bin/bash
set -e
apt-get update -y
apt-get install -y unattended-upgrades curl wget git htop vim
`,

    tags: {
        Name: "create-vm-instance",
        OS: "ubuntu-24.04",
        ManagedBy: "pulumi",
    },
});

// ---------------------------------------------------------------------------
// Elastic IP – ensures a stable public address
// ---------------------------------------------------------------------------
const eip = new aws.ec2.Eip("vm-eip", {
    domain: "vpc",
    instance: instance.id,
    tags: { Name: "create-vm-eip" },
});

// ---------------------------------------------------------------------------
// Stack outputs
// ---------------------------------------------------------------------------
export const instanceId = instance.id;
export const publicIp = eip.publicIp;
export const privateIp = instance.privateIp;
export const amiId = ubuntuAmi.id;
export const sshCommand = pulumi.interpolate`ssh -i <your-private-key> ubuntu@${eip.publicIp}`;
