# OPS-PROD-003 (Issue #243): the reproducible, hardened production host image (DEFINITION ONLY).
# Building it is a separate, approved host-preparation step (docs/OPS-PRODUCTION-PROVISIONING.md); this file is
# only validated in CI (packer fmt, packer validate -syntax-only). The build uses Session Manager: no inbound SSH,
# no key pair, no public IP. The base image and every installed artefact are pinned and checksum-verified.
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
  description = "The reviewed, pinned base image (Ubuntu 24.04 LTS, amd64). Never a moving tag or a latest lookup."
  type        = string

  validation {
    condition     = can(regex("^ami-[0-9a-f]{8,17}$", var.base_ami_id))
    error_message = "The base_ami_id must be an explicit AMI id."
  }
}

variable "build_subnet_id" {
  description = "A private subnet with the Systems Manager endpoints; the builder has no public IP."
  type        = string
}

variable "build_security_group_id" {
  description = "A security group with no inbound rules."
  type        = string
}

variable "instance_profile" {
  description = "Instance profile with only the managed Session Manager core policy."
  type        = string
}

variable "kms_key_id" {
  description = "The environment KMS key: the image snapshots are encrypted with it."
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

variable "image_version" {
  type = string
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
  kms_key_id                  = var.kms_key_id
  ssh_interface               = "session_manager"
  communicator                = "ssh"
  ssh_username                = "ubuntu"
  temporary_key_pair_type     = "ed25519"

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
    kms_key_id            = var.kms_key_id
    delete_on_termination = true
  }

  tags = {
    Name        = "divalhr-prod-host-${var.image_version}"
    Project     = "divalhr"
    Environment = "production"
    SourceSha   = var.source_commit
    BaseAmi     = var.base_ami_id
  }
  snapshot_tags = {
    Project     = "divalhr"
    Environment = "production"
  }
}

build {
  sources = ["source.amazon-ebs.production_host"]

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
    inline          = ["bash /tmp/provision.sh /tmp/provision-manifest.env"]
  }

  provisioner "shell" {
    execute_command = "sudo -n bash '{{ .Path }}'"
    inline          = ["bash /tmp/harden.sh"]
  }

  # Hardening removes the SSH server the builder is using: this is the last step and the disconnect is expected.
  provisioner "shell" {
    execute_command   = "sudo -n bash '{{ .Path }}'"
    expect_disconnect = true
    inline            = ["systemctl disable --now ssh.socket ssh.service 2>/dev/null || true", "apt-get purge -y openssh-server", "rm -f /tmp/provision.sh /tmp/harden.sh /tmp/provision-manifest.env"]
  }
}
