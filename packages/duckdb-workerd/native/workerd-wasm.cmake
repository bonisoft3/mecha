cmake_minimum_required(VERSION 3.10)
project(duckdb_workerd VERSION 0.1)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(CMAKE_CXX_FLAGS "${CMAKE_CXX_FLAGS} -std=c++17 -DDUCKDB_WASM=1 -DFSST_MUST_ALIGN -DDISABLE_EXTENSION_LOAD=1 -DNDEBUG -fwasm-exceptions -DWEBDB_FAST_EXCEPTIONS=1 -sUSE_PTHREADS=0 -DDUCKDB_NO_THREADS=1 -DDUCKDB_CUSTOM_PLATFORM=wasm_eh -DNANOARROW_NAMESPACE=DuckDBExtnanoarrow")
set(CMAKE_C_FLAGS_RELEASE "-Oz")
set(CMAKE_CXX_FLAGS_RELEASE "-Oz")

include_directories(
  "${DUCKDB_WASM_LIB_DIR}/include"
  "${DUCKDB_CORE_DIR}/include"
  "${DUCKDB_CORE_DIR}/include/fmt_inc"
  "${DUCKDB_CORE_DIR}/include/utf8proc"
  "${DUCKDB_CORE_DIR}/include/re2"
  "${RAPIDJSON_DIR}/include")

add_library(
  duckdb_web
  ${DUCKDB_WASM_LIB_DIR}/src/arrow_insert_options.cc
  ${DUCKDB_WASM_LIB_DIR}/src/arrow_ipc_writer.cc
  ${DUCKDB_WASM_LIB_DIR}/src/config.cc
  ${DUCKDB_WASM_LIB_DIR}/src/csv_insert_options.cc
  ${DUCKDB_WASM_LIB_DIR}/src/insert_options.cc
  ${DUCKDB_WASM_LIB_DIR}/src/io/buffered_filesystem.cc
  ${DUCKDB_WASM_LIB_DIR}/src/io/file_page_buffer.cc
  ${DUCKDB_WASM_LIB_DIR}/src/io/file_stats.cc
  ${DUCKDB_WASM_LIB_DIR}/src/io/glob.cc
  ${DUCKDB_WASM_LIB_DIR}/src/io/ifstream.cc
  ${DUCKDB_WASM_LIB_DIR}/src/io/memory_filesystem.cc
  ${DUCKDB_WASM_LIB_DIR}/src/io/web_filesystem.cc
  ${DUCKDB_WASM_LIB_DIR}/src/json_dataview.cc
  ${DUCKDB_WASM_LIB_DIR}/src/json_insert_options.cc
  ${DUCKDB_WASM_LIB_DIR}/src/json_typedef.cc
  ${DUCKDB_WASM_LIB_DIR}/src/udf.cc
  ${DUCKDB_WASM_LIB_DIR}/src/utils/parking_lot.cc
  ${DUCKDB_WASM_LIB_DIR}/src/utils/shared_mutex.cc
  ${DUCKDB_WASM_LIB_DIR}/src/utils/thread.cc
  ${DUCKDB_WASM_LIB_DIR}/src/utils/wasm_response.cc
  ${DUCKDB_WASM_LIB_DIR}/src/main_thread.cc
  ${DUCKDB_WASM_LIB_DIR}/src/query_thread.cc
  ${DUCKDB_WASM_LIB_DIR}/src/webdb.cc
  ${DUCKDB_WASM_LIB_DIR}/src/webdb_api.cc)

add_library(duckdb_web_httplib STATIC ${DUCKDB_WASM_LIB_DIR}/src/http_wasm.cc)

file(GLOB CORE_ARCHIVES "${DUCKDB_CORE_DIR}/lib/*.a")
list(SORT CORE_ARCHIVES)

add_executable(duckdb_wasm ${DUCKDB_WASM_LIB_DIR}/src/wasm_main.cc)
target_link_libraries(
  duckdb_wasm
  duckdb_web
  duckdb_web_httplib
  "-Wl,--start-group"
  ${CORE_ARCHIVES}
  "-Wl,--end-group")

set_target_properties(
  duckdb_wasm
  PROPERTIES
    LINK_FLAGS
    "-Oz -fwasm-exceptions -sUSE_PTHREADS=0 -sSTACK_SIZE=1048576 -sFILESYSTEM=0 -sENVIRONMENT=web -sEXPORT_ES6=1 -sMODULARIZE=1 -sEXPORT_NAME='DuckDB' -sALLOW_BLOCKING_ON_MAIN_THREAD=1 -sWARN_ON_UNDEFINED_SYMBOLS=0 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sEXPORTED_FUNCTIONS='@${DUCKDB_WASM_LIB_DIR}/base_exported_list.txt' -sEXPORTED_RUNTIME_METHODS='[\"ccall\", \"stackSave\", \"stackAlloc\", \"stackRestore\", \"stringToUTF8\", \"lengthBytesUTF8\", \"HEAPU8\", \"HEAP32\", \"HEAPF64\", \"wasmMemory\"]' --js-library=${DUCKDB_WASM_LIB_DIR}/js-stubs.js")
