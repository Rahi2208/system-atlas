// The one public page: static, no script, no data, no token, no path. It only says what this port is.
export const STATUS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>System Atlas</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; color: #222; }
code { background: #eee; padding: 0 .25rem; border-radius: 3px; }
</style>
</head>
<body>
<h1>System Atlas is running</h1>
<p>This is the local server of System Atlas. It only listens on this computer.</p>
<p>The web interface arrives in a later step. For now the data is served by the API under <code>/api</code> and every API call needs the per-run key.</p>
<p>The key is printed in your terminal after <code>#t=</code> in the address. A browser never sends the part after <code>#</code> to the server, and nothing here can read it.</p>
</body>
</html>
`;
