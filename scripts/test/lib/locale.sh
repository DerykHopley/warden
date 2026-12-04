# shellcheck shell=bash
# What the script tests share for their locale cases (#744): a script's checks on a value run in the C locale, so they
# hold ASCII only whatever the caller's locale. Sourced, never run (the CI job runs scripts/test/*.test.sh only); the
# test defines fail and pass first (or sources lib/assert.sh).

# The locale the cases run under: bash's ranges follow it, so there [a-z] also matches é.
# shellcheck disable=SC2034 # read by the tests that source this
readonly locale=en_US.UTF-8

# Stops the test unless bash's [a-z] matches é under $locale. Where it doesn't (the locale isn't installed, say), the
# locale cases would pass by accident.
assert_locale_widens_ranges() {
  env -i LANG=$locale bash --norc -c '[[ é =~ ^[a-z]$ ]]' ||
    fail "bash's [a-z] doesn't match é under $locale, so the locale cases can't fail: is $locale installed (locale -a)?"
  pass "bash's [a-z] matches é under $locale"
}
