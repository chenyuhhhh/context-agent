# Keep durable memory outside session branching

Task Plans, Working Notes, and run events rebuild from the active Pi session branch, while admitted long-term memory is durable external state and is not automatically undone by tree navigation. Every memory retains its source session and entry so users can explicitly correct or forget it, avoiding branch operations silently deleting state that another session may already use.
