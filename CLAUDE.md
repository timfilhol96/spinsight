# Working on Spinsight

## Before starting any work

Fetch and pull first, so work starts from the latest code and doesn't
conflict with changes made elsewhere:

```bash
git fetch origin
```

```bash
git pull --ff-only
```

Then check whether `origin/main` has commits the current branch lacks
(`git log --oneline HEAD..origin/main`) and bring them in before changing
anything. Before adding a migration, check that no other branch already uses
the next number in `supabase/migrations/`.
