# Tests

Everything here runs on mocks: no paid call, no key and no microphone. The mocks of the speech services and of the model APIs replay
scripted answers and refuse what the real services refuse.

```bash
cd engine && npm ci && cd ..
cd swift && swift build -c release && cd ..   # for the suites that run the app's helpers
node tests/run.mjs --list                   # what there is
node tests/run.mjs                          # all of it
node tests/run.mjs ask library              # some of it
```

| Folder | What it covers |
|---|---|
| `engine/` | Ask, search, notes, summaries, costs, and the mock services |
| `engine/voice/` | Voice translation: `c-` one part at a time, `p-` a whole direction on mock services, `n-` the worker as a process |
| `capture/` | Call detection and recording, on synthetic audio |
| `prep/` | Meetings prepared before a call |
| `setup/` | Moving keys to another Mac, removing the app |
| `edge/` | Hostile text in a transcript |
| `fixtures/` | Messages that the TypeScript and the Swift tests both read |

The Swift unit tests live in `swift/Tests`.
