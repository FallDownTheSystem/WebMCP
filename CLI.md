# WebMCP CLI

The CLI lists and calls tools that paired pages expose through WebMCP. It uses the same local bridge as the stdio MCP server, without starting an MCP server or requiring an AI client. It cannot open a tab, click a selector or evaluate JavaScript.

## Discover an open page and call a tool

1. With the automatic userscript installed, open a page or embedded app that publishes tools. No pairing command is needed.
2. Run `webmcp tools list`. The result is `{"tools":[...]}`; each entry includes a `name`, `description` and `inputSchema`. `{"tools":[]}` means no tools are currently available. The script retries automatically if the daemon started after the tab.
3. Copy the **exact name** from that result and supply arguments matching its `inputSchema`. For example, if the listed name is `b731eb105162fbdd:calendar-day`:

   ```sh
   webmcp tools call b731eb105162fbdd:calendar-day '{"date":"2026-04-01"}'
   ```

Frame tools also include a frame identifier, for example `b731eb105162fbdd:frame2.snapshot`. Check the frame origin in the description. After a frame navigates, list its tools again rather than reusing an old name.

Omit the last argument for `{}`. To avoid shell quoting, pass `-` and provide the object on standard input (up to 1 MiB):

```sh
webmcp tools call b731eb105162fbdd:calendar-day - < arguments.json
```

In PowerShell, use `Get-Content -Raw arguments.json | webmcp tools call b731eb105162fbdd:calendar-day -`. Arguments must be a JSON **object**, not an array, a quoted JSON string, or executable code. Re-list tools if the page changes or a previously listed name is unavailable. Invoking a tool can change page state: inspect its description and schema first.

## Results and exit status

| Status | Output |
| --- | --- |
| `0` | One JSON value on stdout: pairing information, the tool list, or the page's MCP tool result. |
| `1` | A page result with `isError: true` is preserved on stdout. If the bridge or operation failed instead, stdout is empty and stderr contains `{"error":{"code":"operation","message":"..."}}`. |
| `2` | Invalid command, argument count or JSON. Stdout is empty; stderr contains an error with `code: "usage"`. |

## Stdio MCP equivalent

Configure your MCP client to run `webmcp --mcp`. Its tool list contains three stable wrapper names so even clients that take a single discovery snapshot can use newly paired pages:

| CLI | MCP wrapper | MCP arguments |
| --- | --- | --- |
| `pair ORIGIN` | `webmcp_pair` | `{"origin":"https://calendar.example"}` |
| `tools list` | `webmcp_list_tools` | `{}` |
| `tools call NAME [arguments]` | `webmcp_call_tool` | `{"name":"b731eb105162fbdd:calendar-day","arguments":{"date":"2026-04-01"}}` |

Pairing and discovery return their JSON as a text content block in MCP. Calls return the page tool's result without wrapping or flattening its content blocks. The MCP tool list itself does **not** contain individual page tools; call `webmcp_list_tools` for the current catalogue. These are the only operations on either interface: no legacy prompt, resource or sampling commands.
