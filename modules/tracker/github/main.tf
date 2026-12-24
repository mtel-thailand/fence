# GitHub Issues, with one label for each column.
terraform {
  required_providers {
    github = { source = "integrations/github" }
  }
}

variable "repo" { type = object({ name = string, id = string, web_url = string }) }
variable "columns" { type = list(string) }

resource "github_issue_label" "column" {
  for_each   = toset(var.columns)
  repository = var.repo.name
  name       = each.key
  color      = "1d76db"
}

output "id" { value = var.repo.id }
output "url" { value = "${var.repo.web_url}/issues" }
