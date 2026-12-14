// Detect the installed API by row/package names, not by version ranges.
export function rootFamily(id) {
  return /^tool-(executor|registry)-(?:native|ptc)$/.exec(id)?.[1]
}

export function ptcPackageFamily(name) {
  return /^@deepseek-ai\/dsh-tool-(executor|registry)-ptc$/.exec(name)?.[1]
}
