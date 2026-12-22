# Workflow patches

Bot identities cannot push `.github/workflows/` changes, so they land here as
`git am` patches. Someone with workflow write access applies one and opens the
pull request:

```shell
git fetch origin && git switch -c <branch> origin/main
git am docs/patches/<name>.patch
git push -u origin <branch>
```

| Patch | Base | What it does |
|---|---|---|
| [0001-release-from-main.patch](0001-release-from-main.patch) | `2465232` | `release.yml` also publishes on a push to `main` whose version a registry is missing, so a merged version bump needs no tag or click. Merging it releases the version then on `main` if it is not yet published. |
