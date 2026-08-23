# Disable arbitrary third-party extensions by default

The first release loads only product-owned runtime modules. User Skills and Prompt Templates may be enabled explicitly, project resources additionally require trust, and arbitrary Pi Extensions remain disabled by default because they execute on the host and can bypass the Docker tool boundary.
