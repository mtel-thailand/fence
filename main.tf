provider "github" { owner = var.repo.owner }

provider "restful" {
  base_url = "${var.oas_url == "" ? "https://oas.invalid" : var.oas_url}/api/control/v1" # without an address, terraform_data.ready explains it
  security = { http = { token = { token = lookup(var.secrets, "OAS_OPERATOR_KEY", "") } } }
}

# The state is the only store of the secrets. `fence secret` writes this resource alone.
resource "terraform_data" "secrets" { input = var.secrets }

locals {
  missing = concat(var.oas_url == "" ? ["OAS_URL"] : [], nonsensitive([for k in concat(["OAS_OPERATOR_KEY", "OAS_WORKER_KEY"], var.worker.secrets) : k if lookup(var.secrets, k, "") == ""]))
}

resource "terraform_data" "ready" {
  lifecycle {
    precondition {
      condition     = length(local.missing) == 0
      error_message = "The state has no value for: ${join(", ", local.missing)}. Store each one with: fence secret <owner>/<name> <NAME>"
    }
  }
}

# Commits of an agent show its bot, if `fence bots` created one. The name and email are public.
locals {
  bots = { for name, _ in var.agents : name => nonsensitive({
    name  = "${jsondecode(var.secrets["GITHUB_APP_${upper(name)}"]).slug}[bot]"
    email = "${jsondecode(var.secrets["GITHUB_APP_${upper(name)}"]).user}+${jsondecode(var.secrets["GITHUB_APP_${upper(name)}"]).slug}[bot]@users.noreply.github.com"
  }) if nonsensitive(contains(keys(var.secrets), "GITHUB_APP_${upper(name)}")) }
}

module "repo" {
  source   = "./modules/repo/${var.repo.kind}"
  name     = var.repo.name
  fence    = var.name
  files    = var.repo.files == null ? null : "${var.dir}/${var.repo.files}"
  rules    = var.repo.rules
  access   = { for name, a in var.agents : name => a.access }
  archived = var.archived
}

module "tracker" {
  source  = "./modules/tracker/${var.tracker.kind}"
  repo    = { name = module.repo.name, id = module.repo.id, web_url = module.repo.web_url }
  columns = var.tracker.columns
}

# One block for each agent kind, because a module source cannot differ between instances.
module "agent_oas" {
  source   = "./modules/agent/oas"
  for_each = { for name, a in var.agents : name => a if var.active && a.kind == "oas" }
  url      = var.oas_url
  fence    = var.name
  name     = each.key
  model    = each.value.model
  prompt   = file("${var.dir}/${each.value.prompt}")
  memory   = each.value.memory
  repo_url = module.repo.url
  repo_key = module.repo.keys[each.key]
  author   = lookup(local.bots, each.key, null)
}

locals {
  agents = { for name, m in module.agent_oas : name => { kind = "oas", id = m.id, endpoint = m.endpoint } }
}

module "worker" {
  source = "./modules/worker/${var.worker.kind}"
  count  = var.active ? 1 : 0
  url    = var.oas_url
  fence  = var.name
  files  = "${var.dir}/${var.worker.files}"
  memory = var.worker.memory
  # The only way a workflow learns what exists. Change `version` when a field changes meaning.
  fence_json = jsonencode({
    version = 1
    name    = var.name
    agents  = local.agents
    repo    = { kind = var.repo.kind, name = "${var.repo.owner}/${var.repo.name}", url = module.repo.url }
    tracker = { kind = var.tracker.kind, id = module.tracker.id, url = module.tracker.url, columns = var.tracker.columns }
  })
  secrets = merge({ for k in var.worker.secrets : k => lookup(var.secrets, k, "") }, { FENCE_AGENT_KEY = lookup(var.secrets, "OAS_WORKER_KEY", "") })
}

# The fence command waits for these after an apply.
output "oas_ids" { value = concat(module.worker[*].id, [for a in module.agent_oas : a.id]) }

output "secrets" {
  value     = terraform_data.secrets.output
  sensitive = true
}
