// Collection payloads from the API are not always the shape the screen needs:
// an error body, a legacy endpoint or a proxy can answer `{ listings: {} }`,
// `{ trends: [...] }` or a bare array for the same route. `res.data.x || []`
// keeps a truthy object and the next `.map` throws during render, blanking the
// page. `listFrom` is the one place that decides what a list is.
//
// Usage:
//   listFrom(res.data)                        // bare array only
//   listFrom(res.data, ['listings', 'docs'])  // bare array or documented wrapper
export const listFrom = (value, keys = []) => {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    for (const key of keys) {
      if (Array.isArray(value[key])) return value[key];
    }
  }
  return [];
};

export default listFrom;
