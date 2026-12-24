terraform {
  required_version = ">= 1.10"

  required_providers {
    github  = { source = "integrations/github", version = "6.13.0" }
    restful = { source = "magodo/restful", version = "0.26.0" }
    tls     = { source = "hashicorp/tls", version = "~> 4.0" }
  }

  # The fence command moves this file to and from the state branch of the fence repo.
  backend "local" { path = var.state_path }

  # State contains private keys and Git keeps every version.
  encryption {
    key_provider "pbkdf2" "passphrase" { passphrase = var.passphrase }
    method "aes_gcm" "this" { keys = key_provider.pbkdf2.passphrase }
    state {
      method   = method.aes_gcm.this
      enforced = true
    }
    plan {
      method   = method.aes_gcm.this
      enforced = true
    }
  }
}
