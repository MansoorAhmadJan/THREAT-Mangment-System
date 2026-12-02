const accountRoles = new Set(["Admin", "Analyst", "Viewer"]);

function isAccountRole(role) {
  return accountRoles.has(role);
}

module.exports = { isAccountRole };
