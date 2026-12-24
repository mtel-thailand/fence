terraform {
  required_providers {
    github = { source = "integrations/github" }
    tls    = { source = "hashicorp/tls" }
  }
}

variable "name" { type = string }
variable "fence" { type = string }
variable "files" { type = string }
variable "rules" { type = any }
variable "access" { type = map(string) }
variable "archived" { type = bool }

resource "github_repository" "this" {
  name                   = var.name
  description            = "Project repo of fence ${var.fence}"
  visibility             = "private"
  auto_init              = true
  has_issues             = true
  has_wiki               = false
  has_projects           = false
  delete_branch_on_merge = true
  archived               = var.archived
}

# Agents and workflows must not be able to approve their own changes through GitHub Actions.
resource "github_workflow_repository_permissions" "this" {
  repository                       = github_repository.this.name
  default_workflow_permissions     = "read"
  can_approve_pull_request_reviews = false
}

resource "tls_private_key" "agent" {
  for_each  = var.access
  algorithm = "ED25519"
}

resource "github_repository_deploy_key" "agent" {
  for_each   = var.access
  repository = github_repository.this.name
  title      = "fence ${each.key}"
  key        = tls_private_key.agent[each.key].public_key_openssh
  read_only  = each.value != "write"
}

resource "github_repository_file" "managed" {
  for_each            = var.files == null ? toset([]) : fileset(var.files, "**")
  repository          = github_repository.this.name
  file                = each.key
  content             = file("${var.files}/${each.key}")
  commit_message      = "chore: update ${each.key} from fence"
  overwrite_on_create = true
}

# A deploy key passes every rule that the repository role of its creator can bypass.
# Tested on 2026-12-24: with a RepositoryRole bypass the rules did not stop an agent.
# So the only bypass is OrganizationAdmin. Do not add a RepositoryRole.
resource "github_repository_ruleset" "paths" {
  count       = length(var.rules.protected_paths) > 0 ? 1 : 0
  repository  = github_repository.this.name
  name        = "fence: protected paths"
  target      = "push"
  enforcement = "active"
  bypass_actors {
    actor_id    = 1
    actor_type  = "OrganizationAdmin"
    bypass_mode = "always"
  }
  rules {
    file_path_restriction {
      restricted_file_paths = flatten([for p in var.rules.protected_paths : ["${p}/**", "${p}/**/*"]])
    }
  }
}

resource "github_repository_ruleset" "default_branch" {
  count       = var.rules.pull_request || length(var.rules.checks) > 0 ? 1 : 0
  repository  = github_repository.this.name
  name        = "fence: default branch"
  target      = "branch"
  enforcement = "active"
  conditions {
    ref_name {
      include = ["~DEFAULT_BRANCH"]
      exclude = []
    }
  }
  bypass_actors {
    actor_id    = 1
    actor_type  = "OrganizationAdmin"
    bypass_mode = "always"
  }
  rules {
    deletion         = true
    non_fast_forward = true
    dynamic "pull_request" {
      for_each = var.rules.pull_request ? [1] : []
      content {
        required_approving_review_count = 0
        dismiss_stale_reviews_on_push   = true
      }
    }
    dynamic "required_status_checks" {
      for_each = length(var.rules.checks) > 0 ? [1] : []
      content {
        strict_required_status_checks_policy = true
        dynamic "required_check" {
          for_each = var.rules.checks
          content { context = required_check.value }
        }
      }
    }
  }
}

resource "github_repository_ruleset" "other_branches" {
  count       = var.rules.agent_branches == null ? 0 : 1
  repository  = github_repository.this.name
  name        = "fence: agent branches"
  target      = "branch"
  enforcement = "active"
  conditions {
    ref_name {
      include = ["~ALL"]
      exclude = ["~DEFAULT_BRANCH", "refs/heads/${var.rules.agent_branches}"]
    }
  }
  bypass_actors {
    actor_id    = 1
    actor_type  = "OrganizationAdmin"
    bypass_mode = "always"
  }
  rules {
    creation = true
    update   = true
    deletion = true
  }
}

output "name" { value = github_repository.this.name }
output "id" { value = github_repository.this.full_name }
output "web_url" { value = github_repository.this.html_url }
output "url" { value = github_repository.this.ssh_clone_url }
output "keys" {
  value     = { for name, k in tls_private_key.agent : name => k.private_key_openssh }
  sensitive = true
}
