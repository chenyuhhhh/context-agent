# Ship an independent npm CLI

The first release will be an independent TypeScript npm CLI named with the working slug `context-agent`, requiring Node 22.19 or newer and optionally Docker for hard-isolated execution. It will keep its own configuration, credentials, data, and cache locations, offer explicit Pi configuration import, and reuse Pi InteractiveMode rather than shipping as a Pi extension or rebuilding the terminal UI.
