variable "url" { type = string }
variable "fence" { type = string }
variable "name" { type = string }
variable "model" { type = string }
variable "prompt" { type = string }
variable "memory" { type = number }
variable "repo_url" { type = string }
variable "repo_key" {
  type      = string
  sensitive = true
}

variable "author" {
  description = "Git name and email. Null: a name made from the fence and the agent."
  type        = object({ name = string, email = string })
}

locals {
  author = coalesce(var.author, { name = "fence-${var.fence}-${var.name}", email = "${var.name}@${var.fence}.fence.invalid" })
}

module "container" {
  source  = "../../oas"
  name    = "fence-${var.fence}-${var.name}"
  runtime = "ante"
  memory  = var.memory
  config  = { instructions = var.prompt, settings = { model = var.model } }
  env = {
    FENCE_NAME          = var.fence
    FENCE_AGENT         = var.name
    FENCE_REPO_URL      = var.repo_url
    GIT_AUTHOR_NAME     = local.author.name
    GIT_AUTHOR_EMAIL    = local.author.email
    GIT_COMMITTER_NAME  = local.author.name
    GIT_COMMITTER_EMAIL = local.author.email
    # Makes `git clone $FENCE_REPO_URL` work with the key from the secret.
    GIT_SSH_COMMAND = "sh -c 'umask 077; printf \"%s\\n\" \"$FENCE_REPO_KEY\" > /tmp/fence-key; exec ssh -i /tmp/fence-key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new \"$@\"' ssh"
  }
  secrets = { FENCE_REPO_KEY = var.repo_key }
}

output "id" { value = module.container.id }
output "endpoint" { value = "${var.url}/${module.container.id}/v1" }
