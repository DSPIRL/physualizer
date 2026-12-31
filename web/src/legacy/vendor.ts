let loading: Promise<string> | null = null;

export function butterchurnSource(): Promise<string> {
  loading ??= Promise.all([import("butterchurn/lib/butterchurn.min.js?raw"), import("butterchurn/LICENSE?raw")]).then(
    ([source, licence]) => `/*! Butterchurn 2.6.7\n${licence.default.replaceAll("*/", "* /")}*/\n${source.default}`,
  );
  loading.catch(() => {
    loading = null;
  });
  return loading;
}
