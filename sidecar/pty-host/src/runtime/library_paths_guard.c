// The entire .libPaths() read runs inside a C-only R_ToplevelExec boundary.
// R errors and interrupts return to C before control returns to Rust.
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <setjmp.h>

typedef void *RlpSexp;
// Keep the layout in sync with LibraryPathsApi in library_paths.rs.
typedef struct {
  RlpSexp (*install)(const char *);
  RlpSexp (*lang1)(RlpSexp);
  RlpSexp (*try_eval)(RlpSexp, RlpSexp, int *);
  RlpSexp (*protect)(RlpSexp);
  void (*unprotect)(int);
  int (*length)(RlpSexp);
  int (*is_string)(RlpSexp);
  RlpSexp (*string_elt)(RlpSexp, ptrdiff_t);
  const char *(*translate_utf8)(RlpSexp);
  int (*top_level_exec)(void (*)(void *), void *);
  uintptr_t base_env;
  void *(*vmax_get)(void);
  void (*vmax_set)(const void *);
} RlpApi;

typedef struct {
  const RlpApi *api;
  unsigned char *bytes;
  size_t capacity;
  size_t *lengths;
  size_t max_paths;
  size_t count;
  int success;
} RlpRead;

static void rlp_read_paths(void *opaque) {
  RlpRead *read = (RlpRead *)opaque;
  const RlpApi *api = read->api;
  RlpSexp call = api->protect(api->lang1(api->install(".libPaths")));
  int error = 0;
  RlpSexp paths = api->protect(api->try_eval(call, *(RlpSexp *)api->base_env, &error));
  int valid = 0;
  if (!error && api->is_string(paths)) {
    int count = api->length(paths);
    if (count >= 0 && (size_t)count <= read->max_paths) {
      size_t used = 0;
      valid = 1;
      for (int index = 0; index < count; ++index) {
        // Copy each transient translation before releasing its R_alloc arena.
        void *mark = api->vmax_get();
        const char *text = api->translate_utf8(api->string_elt(paths, index));
        size_t length = 0, remaining = read->capacity - used;
        if (text) {
          while (length <= remaining && text[length]) ++length;
        }
        if (!text || length > remaining) {
          valid = 0;
        } else {
          memcpy(read->bytes + used, text, length);
          read->lengths[index] = length;
          used += length;
        }
        api->vmax_set(mark);
        if (!valid) break;
      }
      read->count = (size_t)count;
    }
  }
  api->unprotect(2);
  read->success = valid;
}

int rlp_read(const RlpApi *api, unsigned char *bytes, size_t capacity,
             size_t *lengths, size_t max_paths, size_t *count) {
  RlpRead read = {api, bytes, capacity, lengths, max_paths, 0, 0};
  *count = 0;
  if (!api->top_level_exec(rlp_read_paths, &read) || !read.success) return 0;
  *count = read.count;
  return 1;
}

// Native fault injection exercises a non-local exit at every R API call,
// including conversion after a copied prefix. Every jump target stays in C.
#if defined(_MSC_VER)
#define RLP_THREAD_LOCAL __declspec(thread)
#else
#define RLP_THREAD_LOCAL _Thread_local
#endif
static RLP_THREAD_LOCAL jmp_buf rlp_test_jump;
static RLP_THREAD_LOCAL int rlp_test_step, rlp_test_fail_at, rlp_test_inside;
static RLP_THREAD_LOCAL int rlp_test_protected, rlp_test_mode;
static RLP_THREAD_LOCAL char rlp_test_scratch[8];

static void rlp_test_tick(void) {
  if (!rlp_test_inside || ++rlp_test_step == rlp_test_fail_at)
    longjmp(rlp_test_jump, 1);
}
static int rlp_test_toplevel(void (*body)(void *), void *data) {
  rlp_test_step = rlp_test_protected = 0;
  if (setjmp(rlp_test_jump)) {
    rlp_test_inside = rlp_test_protected = 0;
    return 0;
  }
  rlp_test_inside = 1;
  body(data);
  rlp_test_inside = 0;
  return rlp_test_protected == 0;
}
static RlpSexp rlp_test_install(const char *name) { rlp_test_tick(); return (RlpSexp)name; }
static RlpSexp rlp_test_lang1(RlpSexp value) { rlp_test_tick(); return value; }
static RlpSexp rlp_test_eval(RlpSexp call, RlpSexp env, int *error) {
  (void)env;
  rlp_test_tick();
  *error = rlp_test_mode == 1;
  return call;
}
static RlpSexp rlp_test_protect(RlpSexp value) {
  rlp_test_tick(); ++rlp_test_protected; return value;
}
static void rlp_test_unprotect(int count) { rlp_test_tick(); rlp_test_protected -= count; }
static int rlp_test_length(RlpSexp value) {
  (void)value; rlp_test_tick(); return rlp_test_mode == 3 ? 0 : 2;
}
static int rlp_test_is_string(RlpSexp value) {
  (void)value; rlp_test_tick(); return rlp_test_mode != 2;
}
static RlpSexp rlp_test_elt(RlpSexp value, ptrdiff_t index) {
  (void)value; rlp_test_tick(); return (RlpSexp)(index ? "two" : "one");
}
static const char *rlp_test_utf8(RlpSexp value) {
  rlp_test_tick();
  if (rlp_test_mode == 4) return NULL;
  strcpy(rlp_test_scratch, (const char *)value);
  return rlp_test_scratch;
}
static void *rlp_test_vmax_get(void) { rlp_test_tick(); return NULL; }
static void rlp_test_vmax_set(const void *mark) {
  (void)mark; rlp_test_tick(); memset(rlp_test_scratch, '!', sizeof(rlp_test_scratch));
}

int rlp_test_error_and_recovery(void) {
  RlpSexp base = NULL;
  RlpApi api = {rlp_test_install, rlp_test_lang1, rlp_test_eval,
    rlp_test_protect, rlp_test_unprotect, rlp_test_length, rlp_test_is_string,
    rlp_test_elt, rlp_test_utf8, rlp_test_toplevel, (uintptr_t)&base,
    rlp_test_vmax_get, rlp_test_vmax_set};
  unsigned char bytes[7];
  size_t lengths[2], count;
  rlp_test_fail_at = rlp_test_mode = 0;
  bytes[6] = 0x7f;
  if (!rlp_read(&api, bytes, 6, lengths, 2, &count) || bytes[6] != 0x7f) return 0;
  int steps = rlp_test_step;
  for (int fail = 1; fail <= steps; ++fail) {
    rlp_test_fail_at = fail;
    count = 99;
    if (rlp_read(&api, bytes, 6, lengths, 2, &count) || count != 0) return 0;
    rlp_test_fail_at = 0;
    if (!rlp_read(&api, bytes, 6, lengths, 2, &count) || count != 2 ||
        lengths[0] != 3 || lengths[1] != 3 || memcmp(bytes, "onetwo", 6)) return 0;
  }
  // Exact capacity succeeds; oversized snapshots never publish a prefix.
  bytes[5] = bytes[6] = 0x7f;
  if (rlp_read(&api, bytes, 5, lengths, 2, &count) || count ||
      bytes[5] != 0x7f || bytes[6] != 0x7f) return 0;
  if (rlp_read(&api, bytes, 0, lengths, 2, &count) || count) return 0;
  if (rlp_read(&api, bytes, 6, lengths, 1, &count) || count) return 0;
  for (int mode = 1; mode <= 4; ++mode) {
    rlp_test_mode = mode;
    int ok = rlp_read(&api, bytes, 6, lengths, 2, &count);
    if ((mode == 3 ? !ok : ok) || count) return 0;
  }
  rlp_test_mode = 0;
  return rlp_read(&api, bytes, 6, lengths, 2, &count) && count == 2;
}
