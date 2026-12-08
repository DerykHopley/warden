-- A Laptop profile's Langfuse target is optional (Guard Local spec #562, story 1; #1221; docs/data.md, "Laptop
-- profiles"): a Langfuse host and a sealed Application key, or neither, for a Team without Langfuse. One without the
-- other is refused (laptop_profiles_langfuse_both_or_neither). The columns' own checks (the host's pattern, the key's
-- length) pass a null, so they stay. Every row stored before this has both, so it changes no row. Numbered after this
-- spec's 0038, main's 0027 and spec #1072's 0029 (it was 0042 before #1072 landed).
alter table laptop_profiles alter column langfuse_host drop not null;
alter table laptop_profiles alter column application_key drop not null;

alter table laptop_profiles add constraint laptop_profiles_langfuse_both_or_neither
  check ((langfuse_host is null) = (application_key is null));
