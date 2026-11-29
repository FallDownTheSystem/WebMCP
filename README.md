# WebMCP bridge

Let Claude Code, Codex or any MCP client call the [WebMCP](https://github.com/webmachinelearning/webmcp) tools of the pages open in your browser. A userscript connects each tab to a bridge, a small server on your own machine, and this package's MCP server and CLI talk to that bridge.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://cdn.jsdelivr.net/gh/FallDownTheSystem/WebMCP@e7ac07b37ab63f82af1d9c1086352f138ecfc325/docs/how-it-works-dark.svg">
  <img alt="Your agent calls the webmcp MCP server or CLI, which talks to a local bridge on 127.0.0.1:4797. A userscript in a browser tab polls the bridge and forwards each call to the page's tools, or to the tools of an iframe on the page." src="https://cdn.jsdelivr.net/gh/FallDownTheSystem/WebMCP@e7ac07b37ab63f82af1d9c1086352f138ecfc325/docs/how-it-works.svg" width="880">
</picture>

## What WebMCP is

WebMCP is a draft web standard from the W3C Web Machine Learning Community Group. A page describes what it can do as tools, and an agent calls those tools instead of clicking through the interface.

```js
document.modelContext.registerTool({
  name: 'add-todo',
  description: 'Add an item to the todo list',
  inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text']},
  execute: ({text}) => todos.add(text),
});
```

A tool has a name, a description, a JSON Schema for its arguments and an `execute` function. It runs the page's own code, so the screen changes exactly as it would for a person. The [explainer](https://github.com/webmachinelearning/webmcp#readme) covers the design and the [specification](https://webmachinelearning.github.io/webmcp/) defines the API.

## Why a userscript

In November 2026 the only shipping product that calls WebMCP tools is the browser built into the ChatGPT desktop app. Chrome 149 and Edge 150 run origin trials. Firefox and Safari have no implementation. The [implementation status](https://github.com/webmachinelearning/webmcp/blob/main/implementation-status.md) page keeps the current list.

Where a browser does support WebMCP, its tools go only to that browser's own agent. An agent in your terminal can't reach them.

The userscript closes both gaps. On every HTTPS page and on localhost, it loads the official [`@w3c/webmcp-polyfill`](https://www.npmjs.com/package/@w3c/webmcp-polyfill) when the browser has no `document.modelContext`, keeps the native one when it does, and hands the page's tools to the local bridge.

## Install

1. Install the package. It needs Node 22 or later.

   ```sh
   npm install --global @falldownthesystem/webmcp
   ```

2. Add the MCP server to your agent.

   ```sh
   claude mcp add --scope user webmcp -- webmcp --mcp
   codex mcp add webmcp -- webmcp --mcp
   ```

   On Windows, npm installs the command as a `.cmd` file, so start it through `cmd /c`:

   ```sh
   claude mcp add --scope user webmcp -- cmd /c webmcp --mcp
   ```

   Start a new agent session so it loads the server.

3. Install a userscript manager such as [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/). In Chromium browsers, also turn on **Allow User Scripts** in the manager's extension details.
4. Open the [userscript](https://raw.githubusercontent.com/FallDownTheSystem/WebMCP/main/userscript/webmcp.user.js) and confirm the install. The manager downloads the pinned polyfill once, at install. After that the script connects only to `127.0.0.1`; allow it if the manager asks.
5. Open the [demo page](https://falldownthesystem.github.io/WebMCP/), or reload a page that was already open. Then list its tools.

   ```sh
   webmcp tools list
   ```

   `{"tools":[]}` means the bridge runs but no open tab publishes a tool. The first call to a tab's tools waits until you approve it in that tab.

The bridge starts the first time a command needs it. Tabs that opened before it keep retrying and connect on their own.

## MCP server and CLI

`webmcp --mcp` starts a stdio MCP server with two tools. The CLI does the same two things from a shell.

| MCP tool | CLI | Arguments |
| --- | --- | --- |
| `webmcp_list_tools` | `webmcp tools list` | None |
| `webmcp_call_tool` | `webmcp tools call NAME [JSON]` | `name` from the list, and `arguments` as a JSON object |

These two tools never change. The page tools behind them come and go with tabs, and `webmcp_list_tools` returns the ones open now, so a client that reads its tool list only once still reaches every page.

The list is `{"tools":[...]}`. Each entry has the `name` to call, plus the page's `description`, `inputSchema` and `origin`. A name starts with an ID for its tab, and a frame tool also carries its frame number:

```text
b731eb105162fbdd:add-todo
b731eb105162fbdd:frame2.snapshot
```

A frame tool's description begins with the frame's origin in brackets. Names change when a tab reloads or a frame navigates, so list again before you call. A call returns the page tool's result unchanged and times out after 60 seconds.

```sh
webmcp tools call b731eb105162fbdd:add-todo '{"text":"Buy milk"}'
```

- Leave out the JSON to send `{}`, or pass `-` to read it from stdin (up to 1 MiB).
- A command exits with `0` on success and prints one JSON value on stdout. A tool that reports an error still prints its result there, and exits with `1`. When the bridge fails (`1`) or the command is wrong (`2`), stdout stays empty and the reason goes to stderr as JSON.
- `webmcp --daemon` runs the bridge in the foreground, and `webmcp --help` prints the usage.
- `WEBMCP_HOME` moves the folder that holds the bridge's key. The default is `~/.webmcp-local`.
- `WEBMCP_PORT` moves the bridge off port `4797`. Set it wherever the CLI and MCP server run, and change the port in the userscript's `endpoint` line to match.

## Iframes and design canvases

Design tools such as Design artifacts in [Claude Artifacts](https://claude.ai) show each board in its own iframe. Each board is a direct child of the claude.ai page, on a separate origin under `frame.claudeusercontent.com`.

WebMCP shares a cross-origin iframe's tools with its parent only when both sides opt in. The parent grants the iframe `allow="tools"`, and it names the iframe's origin when it reads tools. A canvas that renders your boards does neither, so the page around them sees none of their tools.

The userscript adds an opt-in channel for this case. The page inside the iframe loads the [frame adapter](example/frame-tools.js), names the parent origin it trusts, and passes its tools:

```js
import {exposeFrameTools} from './frame-tools.js';

const stop = exposeFrameTools({
  parentOrigin: 'https://claude.ai',
  tools: [{
    name: 'visible_rows',
    description: 'Count the rows in the current view',
    inputSchema: {type: 'object', properties: {}, additionalProperties: false},
    execute: () => ({visible: grid.rows().length}),
  }],
});
```

The adapter has no dependencies. Copy it into the project, or import it from `https://cdn.jsdelivr.net/npm/@falldownthesystem/webmcp@0.3.0/example/frame-tools.js`.

<details>
<summary><b>How the message channel works</b></summary>

1. The adapter posts `webmcp:available` to the parent origin you named.
2. The userscript in the top page finds each iframe, including ones added later. It creates a `MessageChannel` and posts one port to the frame's exact origin in a `webmcp:connect` message.
3. The adapter takes the port only when the message came from `window.parent` and from the origin you named. It sends its tool list back over the port.
4. The userscript renames each tool to `frameN.<name>`, puts the frame's origin in front of its description, and publishes it with the page's own tools.
5. A call goes from the bridge to the userscript, then over the port into the frame. The tool runs there, and the result returns the same way.

When the top page has WebMCP of its own, native or polyfilled, the userscript also registers the frame's tools there. A browser's built-in agent then sees them too.

</details>

<details>
<summary><b>Limits</b></summary>

- Only direct children of the top page connect. A frame inside a frame doesn't.
- A sandboxed iframe without `allow-same-origin` has no origin to send a port to, so it's skipped.
- The frame never talks to localhost and never sees the bridge's key. It only answers calls on its port.
- A tab publishes up to 256 tools, and a result can be up to 1 MiB of text.

</details>

## Use with UI SDK

[UI SDK](https://ui-sdk.dev) components can be operated by an agent. `registerTools(agent, {allow})` from `@ui-sdk/web/agent` registers three WebMCP tools that cover every UI SDK control on the page:

| Tool | What it does |
| --- | --- |
| `snapshot` | Lists each control with its label, state and the actions it allows |
| `query` | Finds controls, or the choices inside one, by their text |
| `act` | Runs actions such as `setValue` or `press` through the control's own API |

Grids from [UI SDK Table](https://ui-sdk-table.fdts.dev) join the same snapshot, and `act` reads their rows with actions such as `exportData` and `getTotals`.

These tools see controls and their state. They don't see:

- data that no control holds, such as the records behind a search box;
- the text and pictures on the page;
- controls built with plain HTML or another library.

For those, register tools of your own beside the three. A read-only `read` tool that returns the page's text by region covers most of it.

Inside an iframe, skip `registerTools`. Wrap the agent's `agentTools` as tool objects and pass them, with your own tools, to the frame adapter. The example below sets this up.

## Example: a Design artifact your agent can use

In Claude, ask for a new Design artifact with this prompt:

```text
Build a support ticket triage board.

Use UI SDK web components (@ui-sdk/web) for every control and give each one a
visible label. Read https://ui-sdk.dev/web.md first. Use UI SDK Table web
components (ui-sdk-table-web) for a ticket grid with sorting, filtering and row
selection. Read https://ui-sdk-table.fdts.dev/docs/web-components.md first.
Import the controls, @ui-sdk/web/agent and ui-sdk-table-web from esm.sh. Use the
@ui-sdk/web and @ui-sdk/core versions that ui-sdk-table-web lists as peer
dependencies, and add ?deps=@ui-sdk/core@<that version> to every import so they
all share one core. Check that agent.snapshot() lists the grid. Fill the grid
with 40 sample tickets.

Create one agent with createAgent({ allow: step => !step.confirm }) and turn its
agentTools (snapshot, query, act) into { name, description, inputSchema,
execute } objects.

Add a read-only tool named "read" for the board's visible content:
- read({}) returns an outline of headings, regions and controls in reading
  order, each with a ref such as "r3".
- read({ find: "text" }) returns case-insensitive matches with short context
  and the ref of the region around each one.
- read({ ref: "r3" }) returns that region's current text and controls.
- It skips hidden elements and anything marked data-read-private, and never
  returns HTML or form values.

Expose every tool with the frame adapter at
https://cdn.jsdelivr.net/npm/@falldownthesystem/webmcp@0.3.0/example/frame-tools.js:
exposeFrameTools({ parentOrigin: 'https://claude.ai', tools: [...sdkTools, read] })
Don't call registerTools or document.modelContext inside the board.
```

Keep the artifact open in a browser with the userscript installed, then ask your agent:

> Use webmcp to list the board's tools. Show only the high priority tickets, then read the board and tell me which customer has the most of them.

## Security

- The bridge listens only on loopback, port `4797` by default, and rejects any other Host header.
- Web pages can't reach the bridge. It refuses every browser request that doesn't come from an extension, and a tab can publish and answer only its own tools.
- The CLI and MCP server sign each request with a key stored in `~/.webmcp-local`. Pages never see it.
- Your agent sees every open tab's tools, but it can't run one until you approve that tab or frame. The first call shows a prompt in the page, and the call waits for your answer:
  - **Allow in this tab** lasts until the tab reloads.
  - **Always allow** remembers the site. For a frame, it covers the sibling subdomains too, since design canvases give each board its own.
  - **Deny** refuses every call to that tab or frame until the tab reloads.

  The **Agent access** notice in the corner revokes both kinds of approval. Click its light to fold it. A page can't approve its own prompt: the buttons accept only real clicks, and they unlock after a short delay. If the page hides or removes the prompt, the call fails.
- Tool names, descriptions and results come from web pages. Treat them as untrusted input, and read a tool's description before your agent calls it. Turn the userscript off to disconnect every tab.

## Development

`npm test` runs the unit tests for the bridge, CLI, MCP server and userscript. `node scripts/test-browser.mjs` runs the same paths end to end in Edge with `puppeteer-core`. Point `WEBMCP_POLYFILL` at a local copy of the polyfill first.

## License

[MIT](LICENSE). The polyfill that the userscript loads is the W3C's, under its own [Apache 2.0 license](https://github.com/w3c-oss/webmcp-polyfill/blob/main/LICENSE).
