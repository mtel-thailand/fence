# Four agents turn specs into merged code. See PLAN.md. Change name, owner and repo before use.
name = "team"

repo = {
  kind  = "github"
  owner = "acme" # your GitHub organization
  name  = "shop"
  files = "repo"
  rules = {
    protected_paths = [".github", "specs"]
    agent_branches  = "fence/**"
    pull_request    = true
    checks          = ["check"]
  }
}

tracker = {
  kind    = "github"
  columns = ["Ready", "Design", "Development", "Review", "Merge", "Done", "Blocked"]
}

# `fence bots` creates one GitHub App for each role in bots.json, and stores these secrets.
worker = {
  kind    = "oas"
  files   = "worker"
  secrets = ["GITHUB_APP_WORKER", "GITHUB_APP_PO", "GITHUB_APP_DESIGNER", "GITHUB_APP_DEVELOPER", "GITHUB_APP_REVIEWER"]
}

agents = {
  po        = { kind = "oas", model = "mtel/claude-opus-5-5", prompt = "prompts/po.md", access = "read" }
  designer  = { kind = "oas", model = "mtel/claude-opus-5-5", prompt = "prompts/designer.md", access = "write" }
  developer = { kind = "oas", model = "mtel/claude-opus-5-5", prompt = "prompts/developer.md", access = "write", memory = 1024 }
  # A different model from the developer, so it is less likely to repeat the same mistakes.
  reviewer = { kind = "oas", model = "mtel/gpt-6-astra", prompt = "prompts/reviewer.md", access = "read" }
}
