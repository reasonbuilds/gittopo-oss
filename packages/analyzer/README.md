# @gittopo/analyzer

Build a map of the files, services and database tables in a local JavaScript or TypeScript repository. The analyzer reads the checkout without running its application.

```js
import { analyzeRepository } from "@gittopo/analyzer";

const map = await analyzeRepository({
  rootDir: ".",
  owner: "reasonbuilds",
  name: "gittopo-oss",
  commitSha: "1234567",
});
console.log(map.stats);
```

Set `rootDir`, `owner`, `name` and `commitSha` to match the checkout you want to map.
