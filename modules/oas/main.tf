# One OAS container: an agent (runtime ante) or a worker (runtime workspace).
# The fence command restarts it when secrets changed, and waits until OAS applied the last revision.
terraform {
  required_providers {
    restful = { source = "magodo/restful" }
  }
}

variable "name" {
  type = string
  validation {
    condition     = length(var.name) <= 40
    error_message = "OAS permits 40 characters: fence-<fence>-<agent>."
  }
}
variable "runtime" { type = string }
variable "config" { type = any }
variable "memory" { type = number }
variable "env" { type = map(string) }
variable "secrets" {
  type      = map(string)
  sensitive = true
}

resource "restful_resource" "this" {
  path = "/agents"
  body = {
    name    = var.name
    runtime = var.runtime
    config = merge(var.config, {
      schemaVersion = 1
      resources     = { tier = "custom", cpus = 1, memoryMb = var.memory }
      env           = tomap(var.env) # a map, so that sync shows variables that were added by hand
    })
  }

  # The list omits deleted agents. A read by ID still returns them.
  read_path     = "$(path)"
  read_selector = "data.#(id==\"$(body.id)\")"
  output_attrs  = ["id"]

  # OAS replaces the whole config, so the provider must send all of it.
  update_path          = "$(path)/$(body.id)"
  update_method        = "PATCH"
  merge_patch_disabled = true
  force_new_attrs      = ["name", "runtime"]

  # OAS cannot attach an old volume to a new agent.
  delete_path  = "$(path)/$(body.id)"
  delete_query = { purge = ["true"] }
  poll_delete = {
    status_locator    = "body.status"
    status            = { success = "deleted", pending = ["deleting"] }
    default_delay_sec = 3
  }
}

resource "restful_resource" "secret" {
  for_each         = nonsensitive(toset(keys(var.secrets)))
  path             = "/agents/${restful_resource.this.output.id}/secrets/${each.key}"
  create_method    = "PUT"
  update_method    = "PUT"
  body             = { value = var.secrets[each.key] }
  write_only_attrs = ["value"]
  read_path        = "/agents/${restful_resource.this.output.id}/secrets"
  read_selector    = "data.#(key==\"${each.key}\")"
  update_path      = "$(path)"
  delete_path      = "$(path)"
  output_attrs     = ["key"]
}

output "id" { value = restful_resource.this.output.id }
