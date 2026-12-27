// GLOB treats underscores in the reserved prefix as literal characters.
export const SELECT_USER_SCHEMA_OBJECTS =
  "SELECT type, name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'";
