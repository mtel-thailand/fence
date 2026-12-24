variable "url" { type = string }
variable "fence" { type = string }
variable "files" { type = string }
variable "memory" { type = number }
variable "fence_json" {
  type = string
  validation {
    condition     = length(var.fence_json) <= 10000
    error_message = "OAS permits 10,000 characters in a variable."
  }
}
variable "secrets" {
  type      = map(string)
  sensitive = true
}

locals {
  files = { for f in fileset(var.files, "**") : f => file("${var.files}/${f}") }
}

module "container" {
  source  = "../../oas"
  name    = "fence-${var.fence}-worker"
  runtime = "workspace"
  memory  = var.memory
  config = {
    workspace = {
      devcontainer = {
        build            = { dockerfile = "Dockerfile" }
        postStartCommand = "sh /opt/worker/fence-start.sh"
      }
      files = merge(local.files, {
        Dockerfile = "${lookup(local.files, "Dockerfile", "FROM alpine:3.22\nRUN apk add --no-cache nodejs")}\nCOPY . /opt/worker/\n"
        # OAS reads services and crontab from the volume, after this script and before it starts them.
        "fence-start.sh" = <<-EOT
          set -eu
          mkdir -p /etc/fence /var/lib/oas/.oas
          printf '%s' "$FENCE_JSON" > /etc/fence/fence.json
          for f in services crontab; do
            rm -f "/var/lib/oas/.oas/$f"
            [ ! -f "/opt/worker/$f" ] || cp "/opt/worker/$f" "/var/lib/oas/.oas/$f"
          done
        EOT
      })
    }
  }
  env     = { FENCE_NAME = var.fence, FENCE_JSON = var.fence_json }
  secrets = var.secrets
}

check "flat" {
  assert {
    condition     = alltrue([for f in keys(local.files) : can(regex("^[A-Za-z0-9._-]+$", f))])
    error_message = "OAS permits only files, not folders, in the worker folder."
  }
}

output "id" { value = module.container.id }
