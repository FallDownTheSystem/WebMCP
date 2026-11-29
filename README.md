# WebMCP for a local CLI

List and call the tools published by open pages and embedded applications. The CLI and stdio MCP server use the same local daemon. The userscript connects when a document has tools and reconnects when the daemon starts or restarts. No pairing code, per-tab menu, or per-call prompt is required by the bridge.

## Install

1. From this checkout, install dependencies with `npm ci` and run `node src/main.js tools list` to start the daemon. Alternatively, install the package and run `webmcp tools list`. An older running daemon must be restarted with the updated code.
2. With Tampermonkey installed, open the [local userscript installer](http://127.0.0.1:4797/install/webmcp.user.js). Install or update the script once. Its only extension network destination is `127.0.0.1`. The browser or manager may ask for that installation permission; the bridge does not ask for permission per tab or site.
3. Reload tabs that were open before installation. Open an app with tools and run `webmcp tools list`. Copy the exact name to call it, for example `webmcp tools call NAME '{}'`. Use `webmcp --mcp` for a stdio MCP client. See [CLI.md](CLI.md) for the wrapper names and PowerShell examples.

## Publish actions

**Ordinary web pages.** Register tools with `document.modelContext.registerTool`. The userscript preserves native WebMCP when present and supplies the [pinned official polyfill](https://www.npmjs.com/package/@w3c/webmcp-polyfill/v/0.2.0) when absent. It calls discovered tool handles rather than evaluating JavaScript. A native implementation must support discovery and execution. Standard cross-origin discovery follows the browser or polyfill's delegation rules.

**Embedded apps.** An iframe can explicitly publish application functions to its parent even when the viewer does not delegate the browser's `tools` feature. Include [the frame adapter](example/frame-tools.js) in the framed app and name the intended immediate parent origin:

```js
import { exposeFrameTools } from './frame-tools.js';

const stop = exposeFrameTools({
  parentOrigin: 'https://viewer.example',
  tools: [{
    name: 'inventory_count', description: 'Count visible stock items',
    inputSchema: {type:'object', properties:{}, additionalProperties:false},
    execute: () => ({visible: inventory.visibleRows.length}),
  }],
});
```

The parent userscript finds direct frames automatically, including frames added after page load. It sends a `MessagePort` to the frame's exact origin. Only an app that accepts that parent and publishes a catalog joins the bridge. Calls run in the owning frame. Tool names include a frame prefix and a document identifier, so two open apps can both offer `inventory_count`. When the parent has a compatible WebMCP registry, the userscript also registers the frame's proxy tools there. No frame content is scraped. Loading a site with no published actions gives the CLI nothing to call. The bridge does not invent actions for arbitrary controls or bypass browser restrictions on injection.

## Transport

The manager handles loopback requests; the frame never receives the local session credential. The daemon binds to `127.0.0.1`, checks its Host header, and keeps the authenticated local control API separate from the userscript channel. Browser sessions can publish their own catalog and answer their own calls, not list or call other tabs. Closing a document removes its tools; lost connections expire. The local CLI uses the same control API for automatic and legacy sessions.

Installing the userscript makes supported tools available automatically on matching pages. Tool descriptions and results are supplied by those pages and are untrusted. The local client should inspect a tool before using it. Disable the userscript to turn off automatic connections.

## Tests

`npm test` runs the daemon, CLI, MCP and userscript unit tests. `node scripts/test-browser.mjs` runs the browser integration with Edge, `puppeteer-core` and a local copy of the pinned polyfill (`WEBMCP_POLYFILL`). It uses separate CLI and MCP processes and the real loopback transport. Only the userscript manager APIs are simulated.

Derived from the [original WebMCP prototype](https://github.com/jasonjmcghee/WebMCP). See [LICENSE](./LICENSE). The separately distributed official WebMCP polyfill has its own [Apache 2.0 license](https://github.com/w3c-oss/webmcp-polyfill/blob/aca68330c92fab07c40969ac9404133e9452712e/LICENSE).
