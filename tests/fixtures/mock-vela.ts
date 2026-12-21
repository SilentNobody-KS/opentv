import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export async function mockVela(t: TestContext, home: string, authUrl: string) {
  const vela = join(home, 'vela');
  await writeFile(vela, `#!/bin/sh
cd "$AMR_HOME" || exit 1
case "$1" in
  --version) echo mock ;;
  whoami) test -f confirmed && echo 'ID: private-identity' ;;
  login)
    echo started >> launches
    echo $$ > pid
    if test -f silent; then exec sleep 30; fi
    if test -f rejected; then
      echo 'Open this URL to continue:'
      echo 'https://open-design.ai/authorize?access_token=private-value'
      exec sleep 30
    fi
    echo 'Cookie: private-cookie' >&2
    if test -f unavailable; then echo 'token=private-value' >&2; exit 1; fi
    sleep 0.1
    echo 'Open this URL to continue:'
    echo '${authUrl}'
    for i in $(seq 1 200); do
      test -f confirmed && exit 0
      sleep 0.05
    done
    exit 1 ;;
esac
`, { mode: 0o700 });

  // Account verification also reads workspace and billing state.
  const api = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  t.after(() => {
    api.closeAllConnections();
    api.close();
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  if (!address || typeof address === 'string') throw new Error('Missing mock account server port');
  return { vela, apiUrl: 'http://127.0.0.1:' + address.port };
}
