cmake_minimum_required(VERSION 3.5.0)
project(msync_napi)

set(NATIVERENDER_ROOT_PATH ${CMAKE_CURRENT_SOURCE_DIR})
add_library(msync_napi SHARED msync_napi.cpp)

# Link prebuilt `libmsync_ffi.so` compiled from `glc-works/msync-core` for `aarch64-unknown-linux-ohos`.
target_link_libraries(msync_napi PUBLIC libace_napi.z.so ${NATIVERENDER_ROOT_PATH}/../../../libs/${OHOS_ARCH}/libmsync_ffi.so)
