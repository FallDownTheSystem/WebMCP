#!/usr/bin/env node
const args = process.argv.slice(2);
try {
	if (args.length === 1 && args[0] === '--daemon') {
		await (await import('./bridge.js')).serve();
	} else if (args.length === 1 && args[0] === '--mcp') {
		await (await import('./server.js')).runMcpServer();
	} else {
		const {runCli, CLI_USAGE} = await import('./cli.js');
		if (args.length === 1 && ['--help','-h'].includes(args[0])) console.log(CLI_USAGE);
		else process.exitCode = await runCli(args);
	}
} catch (error) {
	console.error(JSON.stringify({error:error.message})); process.exitCode = 1;
}
