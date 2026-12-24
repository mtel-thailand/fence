# The smallest fence: one agent, and a worker that asks it a question every minute.
name = "hello"

repo = {
  kind  = "github"
  owner = "acme" # your GitHub organization
  name  = "fence-hello"
}

tracker = { kind = "github", columns = ["Ready", "Done"] }

worker = { kind = "oas", files = "worker" }

agents = {
  greeter = { kind = "oas", model = "mtel/claude-haiku-5-5", prompt = "prompts/greeter.md", access = "read" }
}
