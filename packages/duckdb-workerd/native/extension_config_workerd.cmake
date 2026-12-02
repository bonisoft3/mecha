duckdb_extension_load(json)
duckdb_extension_load(icu)
duckdb_extension_load(parquet)
duckdb_extension_load(nanoarrow
                      SOURCE_DIR ${DUCKDB_NANOARROW_DIR}
                      LINKED_LIBS "../../_deps/nanoarrow-build/lib*.a")
