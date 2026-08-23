# Build a standalone product on the Pi SDK

The assistant will be distributed as its own TypeScript CLI with its own product identity and configuration, while initially reusing Pi SDK sessions and InteractiveMode. This keeps the product independent without spending the first phase rebuilding model integration, session management, tools, and terminal interaction.
