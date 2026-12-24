# --- Set by the fence command ---------------------------------------------------------------

variable "state_path" { type = string }

variable "passphrase" {
  type      = string
  sensitive = true
}

variable "dir" {
  description = "Folder with the content of the fence repo."
  type        = string
}

variable "active" {
  description = "False after a normal teardown: no worker and no agents."
  type        = bool
  default     = true
}

variable "archived" {
  type    = bool
  default = false
}

variable "oas_url" {
  description = "Address of OAS. The fence command reads it from the state."
  type        = string
  default     = ""
}

variable "secrets" {
  description = "All secrets of the fence. The fence command reads them from the state and passes them back."
  type        = map(string)
  default     = {}
  sensitive   = true
}

# --- The definition of a fence: fence.tfvars --------------------------------------------------

variable "name" {
  type = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{0,19}$", var.name))
    error_message = "Use 1 to 20 lowercase letters, digits and dashes."
  }
}

variable "repo" {
  type = object({
    kind  = string
    owner = string
    name  = string
    files = optional(string) # folder of managed files. Setup restores them.
    rules = optional(object({
      protected_paths = optional(list(string), []) # folders that only organization admins may change
      agent_branches  = optional(string)           # agents may push only to these branches, for example "fence/**"
      pull_request    = optional(bool, false)      # the default branch accepts only pull requests
      checks          = optional(list(string), []) # required checks for the default branch
    }), {})
  })
}

variable "tracker" {
  type = object({
    kind    = string
    columns = list(string)
  })
}

variable "worker" {
  type = object({
    kind    = string
    files   = string # flat folder: optional Dockerfile, services and crontab
    memory  = optional(number, 256)
    secrets = optional(list(string), []) # names. The values are in the state.
  })
}

variable "agents" {
  type = map(object({
    kind   = string
    model  = string
    prompt = string
    access = string
    memory = optional(number, 256)
  }))
  validation {
    condition     = alltrue([for a in var.agents : contains(["oas"], a.kind)])
    error_message = "The only agent kind is oas."
  }
  validation {
    condition     = alltrue([for a in var.agents : contains(["read", "write"], a.access)])
    error_message = "access is read or write."
  }
  validation {
    condition     = alltrue([for n, _ in var.agents : can(regex("^[a-z0-9][a-z0-9-]{0,11}$", n)) && n != "worker"])
    error_message = "Agent names have 1 to 12 lowercase letters, digits and dashes. The name worker is reserved."
  }
}
