# Offline checks of the configuration. Providers are mocked, so this proves wiring, not provider behavior.
mock_provider "github" {}
mock_provider "restful" {
  mock_resource "restful_resource" {
    defaults = { output = { id = "abcd1234" } }
  }
}
mock_provider "tls" {}

variables {
  state_path = "unused.tfstate"
  passphrase = "only-for-tests-0123456789"
  dir        = "examples/hello"
  oas_url    = "https://oas.example.com"
  secrets    = { OAS_OPERATOR_KEY = "operator", OAS_WORKER_KEY = "worker" }
}

run "active" {
  command = plan
  assert {
    condition     = length(module.agent_oas) == 1 && length(module.worker) == 1
    error_message = "An active fence has its agents and its worker."
  }
}

run "inactive" {
  command = plan
  variables {
    active   = false
    archived = true
  }
  assert {
    condition     = length(module.agent_oas) == 0 && length(module.worker) == 0
    error_message = "A fence that was torn down has no agents and no worker."
  }
}

run "refuses_unknown_agent_kind" {
  command = plan
  variables {
    agents = { a = { kind = "other", model = "m", prompt = "prompts/greeter.md", access = "read" } }
  }
  expect_failures = [var.agents]
}

run "refuses_missing_secrets" {
  command = plan
  variables { secrets = { OAS_OPERATOR_KEY = "operator" } }
  expect_failures = [terraform_data.ready]
}

run "refuses_missing_address" {
  command = plan
  variables { oas_url = "" }
  expect_failures = [terraform_data.ready]
}
