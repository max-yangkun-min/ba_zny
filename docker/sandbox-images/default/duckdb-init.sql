SET autoinstall_known_extensions = false;
SET autoload_known_extensions = false;
SET allow_community_extensions = false;
SET extension_directory = '/opt/blade/duckdb-extensions';
LOAD excel;
SET threads = 1;
SET memory_limit = '512MB';
