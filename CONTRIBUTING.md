# Contributing

Issues and pull requests are welcome; please write them in English.

## How the project is run

Mimeet has one maintainer, who reviews and merges every change and makes the releases. Replies are on a best-effort basis.
For anything larger than a small fix, please open an issue first, so we can agree on the approach before you spend time on it.

## Working on the code

- Build the app: `install/build-app.sh` (Apple silicon, the command line tools of Xcode 26.6 or later, Node 22).
- The tests run on mocks and make no paid calls: `node tests/run.mjs` runs them all, `node tests/run.mjs --list` names them.
  Include the result in your pull request. A new test should fail without your change.
- Type-check the engine: `cd engine && node_modules/.bin/tsc -p . --noEmit`.
- Never put API keys, recordings, transcripts or other people's data in a commit, an issue or a test. Tests use made-up names.
- How the parts fit together: [ARCHITECTURE.md](ARCHITECTURE.md).

## License of your contribution

By sending a pull request you confirm that you wrote the change or have the right to submit it, and you agree that it is
published under this project's MIT license.

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).
