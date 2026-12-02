// Imported first by every test that can look for an install: without it, a machine with armor1 v3 installed would run its
// real binary, which sends real events.
process.env["ARMOR1_TEST_BINARY_HOME"] = "/nonexistent/armor1-v3"
