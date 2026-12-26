# copse2

Lets an AI agent, or a test, work inside a running Cocos Creator 3.x or PixiJS 8 canvas game: `eval` with the game's own
helpers in scope, real browser input, and scripts that replay in CI.

```bash
npm install && npm run build
claude mcp add copse2 -- node /abs/path/to/copse2/src/cli.js mcp
```

`copse2 <command>` in the docs is `node src/cli.js <command>`, or run `npm link` once.

Working on the code: [`CLAUDE.md`](CLAUDE.md). Using it: [`docs/MCP.md`](docs/MCP.md). MIT.
