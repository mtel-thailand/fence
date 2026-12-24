/** The useful part of a check log: from the first failure, else the end. */
export function failure(text) {
  const own = text.replace(/^\S+Z /gm, "").split("##[error]")[0]
  const at = own.search(/^\s*(not ok|✖|FAIL|npm error|\w*Error:)/m)
  return at < 0 ? own.slice(-3000) : own.slice(at, at + 3000)
}
