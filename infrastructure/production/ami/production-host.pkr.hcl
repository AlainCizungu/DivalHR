# OPS-PROD-003 (Issue #243): the reproducible, hardened production host image definition.
# It is built by ops/production/ami_stage.py on its own temporary, isolated build substrate BEFORE the production plan;
# nothing here depends on the production stack. Packer uses Session Manager only: the builder has no public IP and no
# inbound rule. The SSH communicator needs a key, so Packer generates an EPHEMERAL, builder-only key pair with an exact
# name derived from the run id (R244-2); it is never attached to a production instance and the stage fails if any build
# key pair remains afterwards. Every artefact is pinned and uploaded from the operator's checksum-verified download.
packer {
  required_version = ">= 1.11.0"

  required_plugins {
    amazon = {
      source  = "github.com/hashicorp/amazon"
      version = "~> 1.3"
    }
  }
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "base_ami_id" {
  description = "The explicitly approved base image (Ubuntu 24.04 LTS, amd64). Never a moving tag or a latest lookup."
  type        = string

  validation {
    condition     = can(regex("^ami-[0-9a-f]{8,17}$", var.base_ami_id))
    error_message = "The base_ami_id must be an explicit AMI id."
  }
}

variable "build_subnet_id" {
  description = "The private subnet of the temporary build substrate."
  type        = string
}

variable "build_security_group_id" {
  description = "The builder security group of the temporary build substrate (no inbound rule)."
  type        = string
}

variable "instance_profile" {
  description = "The temporary build instance profile (Session Manager agent actions only)."
  type        = string
}

variable "source_commit" {
  description = "The approved, merged commit this image is built from."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.source_commit))
    error_message = "The source_commit must be the full 40-character commit."
  }
}

variable "source_tree" {
  description = "The tree of the approved commit."
  type        = string
}

variable "tools_sha256" {
  description = "Digest of the build tooling checksums."
  type        = string
}

variable "image_version" {
  type = string
}

variable "run_id" {
  description = "The build run identifier; every temporary resource carries it."
  type        = string
}

variable "temporary_key_pair_name" {
  description = "The exact name of the Packer-generated ephemeral key pair."
  type        = string
}

variable "artifacts_dir" {
  description = "Local directory of checksum-verified pinned artefacts."
  type        = string
}

source "amazon-ebs" "production_host" {
  region                      = var.region
  source_ami                  = var.base_ami_id
  instance_type               = "t3.large"
  subnet_id                   = var.build_subnet_id
  security_group_id           = var.build_security_group_id
  iam_instance_profile        = var.instance_profile
  associate_public_ip_address = false
  ami_name                    = "divalhr-prod-host-${var.image_version}"
  encrypt_boot                = true
  ssh_interface               = "session_manager"
  communicator                = "ssh"
  ssh_username                = "ubuntu"
  temporary_key_pair_name     = var.temporary_key_pair_name
  temporary_key_pair_type     = "ed25519"
  ssh_clear_authorized_keys   = true

  metadata_options {
    http_tokens                 = "required"
    http_endpoint               = "enabled"
    http_put_response_hop_limit = 1
  }

  launch_block_device_mappings {
    device_name           = "/dev/sda1"
    volume_size           = 30
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
  }

  run_tags = {
    BuildRun    = var.run_id
    Project     = "divalhr"
    Environment = "production-build"
  }
  run_volume_tags = {
    BuildRun = var.run_id
  }
  tags = {
    Name         = "divalhr-prod-host-${var.image_version}"
    Project      = "divalhr"
    Environment  = "production"
    SourceCommit = var.source_commit
    SourceTree   = var.source_tree
    ToolsSha256  = var.tools_sha256
    BaseAmi      = var.base_ami_id
  }
  snapshot_tags = {
    Project      = "divalhr"
    Environment  = "production"
    SourceCommit = var.source_commit
  }
}

build {
  sources = ["source.amazon-ebs.production_host"]

  provisioner "shell" {
    execute_command = "sudo -n bash '{{ .Path }}'"
    inline          = ["install -d -m 0755 /tmp/artifacts"]
  }

  provisioner "file" {
    source      = "${var.artifacts_dir}/"
    destination = "/tmp/artifacts"
  }

  provisioner "file" {
    source      = "provision-manifest.env"
    destination = "/tmp/provision-manifest.env"
  }

  provisioner "file" {
    source      = "provision.sh"
    destination = "/tmp/provision.sh"
  }

  provisioner "file" {
    source      = "harden.sh"
    destination = "/tmp/harden.sh"
  }

  provisioner "shell" {
    execute_command = "sudo -n bash '{{ .Path }}'"
    inline          = ["bash /tmp/provision.sh /tmp/provision-manifest.env /tmp/artifacts"]
  }

  provisioner "shell" {
    execute_command = "sudo -n bash '{{ .Path }}'"
    inline          = ["bash /tmp/harden.sh"]
  }

  # Hardening removes the SSH server the builder is using: this is the last step and the disconnect is expected.
  provisioner "shell" {
    execute_command   = "sudo -n bash '{{ .Path }}'"
    expect_disconnect = true
    inline            = ["systemctl disable --now ssh.socket ssh.service 2>/dev/null || true", "apt-get purge -y openssh-server || true", "rm -rf /tmp/provision.sh /tmp/harden.sh /tmp/provision-manifest.env /tmp/artifacts"]
  }
}
