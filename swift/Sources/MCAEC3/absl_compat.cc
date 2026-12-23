// The abseil functions the WebRTC subset reaches, so no abseil library is linked: the two number formatters its logging and string
// helpers use (through absl::StrCat), as plain snprintf, and the length-error delegate abseil's string helpers call on an impossible
// size. Nothing in the audio path formats numbers or reaches the delegate in normal operation.
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <stdexcept>
#include <string>
#include "absl/base/throw_delegate.h"
#include "absl/strings/numbers.h"
namespace absl {
ABSL_NAMESPACE_BEGIN
namespace numbers_internal {
char* FastIntToBuffer(int32_t i, char* b) { return b + std::max(0, snprintf(b, kFastToBufferSize, "%d", i)); }
char* FastIntToBuffer(uint32_t i, char* b) { return b + std::max(0, snprintf(b, kFastToBufferSize, "%u", i)); }
char* FastIntToBuffer(int64_t i, char* b) { return b + std::max(0, snprintf(b, kFastToBufferSize, "%lld", static_cast<long long>(i))); }
char* FastIntToBuffer(uint64_t i, char* b) { return b + std::max(0, snprintf(b, kFastToBufferSize, "%llu", static_cast<unsigned long long>(i))); }
size_t SixDigitsToBuffer(double d, char* b) { int n = snprintf(b, kSixDigitsToBufferSize, "%g", d); return n < 0 ? 0 : static_cast<size_t>(std::min(n, kSixDigitsToBufferSize - 1)); }
}  // namespace numbers_internal

/** As abseil's own: the standard exception where exceptions are on, otherwise the message and an abort. */
[[noreturn]] void ThrowStdLengthError(const char* what_arg) {
#ifdef ABSL_HAVE_EXCEPTIONS
  throw std::length_error(what_arg);
#else
  std::fprintf(stderr, "%s\n", what_arg);
  std::abort();
#endif
}
[[noreturn]] void ThrowStdLengthError(const std::string& what_arg) { ThrowStdLengthError(what_arg.c_str()); }
ABSL_NAMESPACE_END
}  // namespace absl
