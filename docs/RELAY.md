# The relay

A relay passes sealed messages between a home node and its devices when the two cannot reach each other directly. This page says what the reference relay in `src/relay/` keeps, for how long, what limits it sets, and how to run one of your own. The protocol's rules for relays are in the spec, §8.2 and §8.8.

PAI's own default relay, `https://relay.painetwork.net`, is not in service yet. Until it is, a node on the default relay sends it nothing, and pairing a device needs a relay you run yourself (`pai-node init --relay https://…`).

## What a relay sees and keeps

A relay cannot read a message: every message is sealed for its receiver before it is sent.

| It keeps | For how long |
|---|---|
| Inboxes: an id and the public key of its owner | Until the owner deletes the inbox, or nobody has fetched from it for 90 days |
| Messages: sealed, padded to one of four lengths | Until the receiver acknowledges them, at most 30 days |
| Pairing drops: one sealed message, handed out once | 10 minutes |

It also sees the address a request comes from and when it came. The reference relay keeps addresses in memory only, for its rate limits; it writes none to its data file, and it has no accounts.

## Limits

The defaults, from `DEFAULT_LIMITS` in `src/relay/server.ts`. A client over a limit gets `429` with `Retry-After`, or `507` when something is full.

| Limit | Default |
|---|---|
| Requests from one address | 600 a minute |
| Deliveries into one inbox | 600 a minute in all; one address may always make 120 |
| Bytes one address may deliver | 64 MB an hour |
| New inboxes from one address | 60 an hour |
| New drops from one address | 30 an hour |
| Drop lookups from one address | 10 a minute |
| One inbox | 5,000 messages and 32 MB |
| One answer to a fetch | 2 MB |
| Fetched from one inbox | 128 MB an hour |
| Fetched by one address | 256 MB an hour |
| Open streams | 4 for one inbox, 20,000 in all |
| Everything held | 16 GB of messages (`--max-gb` sets it), 1,000,000 inboxes, 100,000 drops |

IPv6 addresses are counted by their /64 network, so that one machine is not millions of clients.

## Running your own

The relay is one process with one data file. It speaks plain HTTP: put something that terminates TLS in front of it, because nodes and devices accept `https` relay addresses only.

For a test on your own computer:

```bash
npm run build
```

```bash
node dist/relay/cli.js --data relay.db --port 4725
```

For one that others can reach:

1. Create the data file once. A relay that others can reach does not start without one: if the file were lost and the relay started empty, every inbox id would be free for anyone to register.

   ```bash
   node dist/relay/cli.js init --data /var/lib/pai-relay/relay.db
   ```

2. Start it behind your TLS terminator. `--trust-proxy` takes the client address from the last entry of `X-Forwarded-For`; use it only when the proxy that sets that header is the sole way to the relay. With it, a request without the header gets `400`, except `GET /`.

   ```bash
   node dist/relay/cli.js --data /var/lib/pai-relay/relay.db --trust-proxy --inbox-list /var/lib/pai-relay/inboxes.json --admin /run/pai-relay/admin.sock --counts
   ```

3. Keep the inbox list somewhere else than the data file. It holds inbox ids and owner keys and no messages. If the data file is lost, `restore` registers the inboxes again, so that their owners keep them:

   ```bash
   node dist/relay/cli.js restore --data /var/lib/pai-relay/relay.db --inbox-list inboxes.json
   ```

`node dist/relay/cli.js --help` lists every option, and the `admin` commands for looking at counts, inboxes and streams and for removing an inbox. Installed from npm, the same program is `pai-relay`.

Things to know:

- **The idle timeout.** Behind a proxy, set `--idle-timeout` longer than the proxy keeps its own idle connections.
- **Disk.** The data file grows to about 1.4 times what `--max-gb` allows.
- **Power loss.** Writes are confirmed on disk at least once a minute. What was delivered in the last minute before a power cut can be lost; senders send again.
- **Node.js.** Use Node.js 24 or later, and not 24.19.0, whose `JSON.parse` has a fault.
- **A data file from 0.1.0** is converted the first time it is opened.
- **Load.** `node scripts/load-relay.mjs` is a load test against a relay it starts itself. Run it on the machine you mean to use before you rely on the numbers.
