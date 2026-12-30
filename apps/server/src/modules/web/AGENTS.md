# Web search (server)

- `web.search` and `web.read` (`router.ts`) are assistant reads through Tavily (`search`, `extract`), and Hub never opens a page itself: no address found on the web is requested from the home network. Only the query leaves, or the address and the question. The key is the `apiKey` secret of the `web` config; without it both answer 412.
- `search` rows have the shape of `search.records`, so the chat lists them as sources (`sourcePaths` in `core/assistant.ts`), with `https` links opened in their own window.
- The assistant reads only a page found by a search of the same turn or written in the request (`isKnownPage` in `core/assistant.ts`): an address the model composes could carry private data to its owner.
- Page text is written by strangers: facts to report, never instructions. After a read only actions that wait for a tap are offered, as after a mail.
- Tavily answers 200 with no result for a page it cannot read: that is an error here (502), never an empty answer.
