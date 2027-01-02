# Custom model providers

> Lets agents other than the main agent run on any endpoint compatible with the Anthropic Messages API, with no provider-specific code, configured from the dashboard. The main agent can run on one too, but not from the model picker: on a Hostinger install, the setup wizard can connect it to the Hostinger AI Router.

---

## What does this feature do?

By default, agents run on the Anthropic Cloud API, on OpenRouter or on a local Ollama endpoint. The custom provider feature lets you register any endpoint that implements the Anthropic Messages API `/v1/messages`, and assign it to agents. So, for example, the OpenRouter free tier, DeepSeek with your own key, or any Anthropic-compatible proxy can be configured easily.

**Important limit:** only endpoints compatible with the Anthropic Messages API (`/v1/messages`) work. A plain OpenAI endpoint (`/v1/chat/completions`) needs a translating proxy in between. The practical answer for this is the LiteLLM proxy: see the *Connecting OpenCode Go through a LiteLLM proxy* section at the end of this page.

---

## Configuration

### Managing providers (Dashboard)

Settings > Providers tab. From here you can:
- create a new provider (New provider button)
- edit an existing one (Edit button in its row)
- delete one (Delete button in its row). The confirmation names the agents that use the provider: after the delete they do not start until they get another model.

The table's Used by column shows which agent uses which provider.

The provider list is stored in the `store/custom-providers.json` file.

### Provider fields

| Field | Description |
|-------|-------------|
| **Display name** | A human-readable title, shown in the dashboard lists (for example "DeepSeek (own key)") |
| **ID (internal name)** | A unique technical identifier, `a-z 0-9 _ -` characters only. This is the internal reference name, **not the model ID**. You set the model in the agent editor. |
| **Base URL** | The endpoint's root URL, in `https://` or `http://localhost` form. The system sends the `/v1/messages` calls to this URL. `https://` is required, except for localhost/127.x. |
| **Auth header** | How the auth token is passed: `x-api-key` = the `ANTHROPIC_API_KEY` env (Anthropic-style endpoints), `Bearer` = the `ANTHROPIC_AUTH_TOKEN` env (OpenRouter and similar), `none` = no token (Ollama style, the model name is enough) |
| **Vault key name** | The name of the auth token in the Vault (Settings > Vault tab). The token's value never goes into the provider config, only the vault key's name. With `none` auth it can be left empty. |

### Assigning an agent to a provider

1. Open the agent's editor (the pencil icon).
2. In the **Model** dropdown, pick an entry from the "Custom provider" group (for example "my-deepseek").
3. In the custom model ID field, enter the model's identifier (for example `deepseek-chat`). This is what is sent to the provider's endpoint.
4. After saving, the agent uses the custom endpoint from its next start.

The new-agent wizard offers a custom provider the same way: from the Model dropdown too, with the model ID typed into the field that appears next to it. The wizard saves the provider and the model ID separately, as the editor does.

### store/custom-providers.json

```json
{
  "providers": [
    {
      "id": "my-deepseek",
      "label": "DeepSeek (own key)",
      "baseUrl": "https://api.deepseek.com/anthropic",
      "authHeader": "x-api-key",
      "vaultKey": "deepseek-api-key"
    }
  ]
}
```

This file is not committed to git (`.gitignore`).

---

## API endpoints (dashboard-only, not federated)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/custom-providers` | The list of all providers; each one's `usedBy` field holds the names of the agents whose `agent-config.json` points at this provider (hidden workers included) |
| `POST` | `/api/custom-providers` | Create or update (an upsert by `id`) |
| `GET` | `/api/custom-providers/:id` | One provider's data |
| `DELETE` | `/api/custom-providers/:id` | Delete |

Every endpoint needs Bearer token auth (`store/.dashboard-token`), and none is reachable for federated peers.

---

## Security notes

- The `baseUrl` is strictly validated at start: forbidden shell metacharacters, `https://` required (except localhost), a URL parse check.
- The `baseUrl` is the address alone: a user name, a password, `?` and `#` cannot be saved in it. If an address saved earlier holds one, only the address is used, and the Providers list asks for it to be saved again, which removes the rest for good. If the saved value is not a usable address, the agent's start stops with an error.
- The value of a vault key never goes into the provider config: only the key's name is stored.
- If the provider ID set for an agent is not found in `store/custom-providers.json`, the agent's start stops with an error (instead of a silent Ollama fallback). That is why the dashboard names the agents that use a provider (`usedBy`) before a delete.
- A model ID may hold only `a-zA-Z0-9._/:+-` characters, to prevent shell injection in the custom provider branches.
- With a shared config root (no isolated `CLAUDE_CONFIG_DIR` for the agent), the `x-api-key` approval stamp goes into the operator's own `~/.claude.json` file, not into an agent-specific file.
- The `ollama` branch reads the install-level `AGENT_LOCAL_BASE_URL` environment variable for the base URL, while the custom provider branch reads the per-provider `baseUrl` entry stored in `store/custom-providers.json`: the two live independently, side by side.

---

## Connecting OpenCode Go through a LiteLLM proxy

A short guide: how to run an agent on the models of an OpenCode Go subscription (for example `deepseek-v4-flash`) through a LiteLLM proxy.

**Why a proxy?** The custom provider feature accepts only the Anthropic Messages API (`/v1/messages`), while OpenCode Go is OpenAI-style (`/v1/chat/completions`). The LiteLLM proxy sits between the two: upstream it talks to the OpenCode Go OpenAI endpoint, downstream it offers the agent an Anthropic-compatible `/v1/messages`.

```
agent  --/v1/messages-->  LiteLLM proxy  --/v1/chat/completions-->  OpenCode Go
```

**1. LiteLLM proxy.** Install a LiteLLM proxy (docker-compose). The proxy serves on localhost (for example `http://127.0.0.1:4010`); you define the models in the `model_list` of `config.yaml`.

**2. Add the OpenCode Go model** to the `model_list` (your own account's data goes in the `<...>` places):

```yaml
model_list:
  - model_name: deepseek-v4-flash
    litellm_params:
      model: openai/deepseek-v4-flash
      api_base: <OPENCODE_GO_BASE_URL>
      api_key: os.environ/OPENCODE_API_KEY
```

**3. Register LiteLLM as a custom provider** (Dashboard > Settings > Providers > New provider): Base URL = the proxy's root (for example `http://127.0.0.1:4010`); Auth header = `Bearer`; Vault key name = the vault key that holds the LiteLLM `master_key`.

**4. Assign it to an agent** (agent editor): Model = the LiteLLM provider; custom model ID = the `model_name` (for example `deepseek-v4-flash`).

**5. Restart the agent**: from then on it runs on the OpenCode Go model.
