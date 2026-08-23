# Depend on the public Pi SDK without forking

The standalone product will depend only on Pi's public SDK and initially pin version 0.84.1 exactly; the cloned Pi source is reference and debugging material, not product code. This gives up private integration shortcuts in exchange for a clear upgrade boundary, while the absorbed Shadow Mind implementation becomes product-owned internal code.
