"""Independent static public-policy preimages; all vhosts/auth/upstreams synthetic."""
# Written from the historical public policy contract, not from policy builders.
NGINX_MAPS = br'''# preliminary-web-admission-v1
map "$request_method:$uri" $preliminary_route_allowed {
  default 0;
  "~^POST:/preliminary-source-references$" 1;
  "~^POST:/preliminary-summary-previews$" 1;
  "~^POST:/preliminary-publication-requests$" 1;
  "~^POST:/preliminary-publication-requests/reconcile$" 1;
  "~^POST:/preliminary-publications/[0-9a-fA-F-]{36}/withdraw$" 1;
}
map $http_origin $preliminary_origin_allowed {
  default 0;
  "https://admin.social-monitor.app" 1;
}
map $http_content_type $preliminary_json_allowed {
  default 0;
  "~*^application/json(?:;\s*charset=utf-8)?$" 1;
}
map "$preliminary_route_allowed:$preliminary_origin_allowed:$preliminary_json_allowed" $preliminary_post_allowed {
  default 0;
  "1:1:1" 1;
}

'''
NGINX = NGINX_MAPS + b'''map "$request_method:$http_sec_fetch_mode:$http_accept" $admin_api_request {
  default 0;
  ~^(POST|PUT|PATCH|DELETE): 1;
  ~^GET:(cors|same-origin): 1;
  ~^GET:.*application/json 1;
}
server {
  listen 8080;
  server_name social-monitor.app;
  if ($request_method !~ "^(GET|HEAD|OPTIONS)$") { return 405; }
  location / { return 200 "public-read"; }
}
server {
  listen 8080;
  server_name admin.social-monitor.app;
  set $preliminary_method_allowed 0;
  if ($request_method ~ "^(GET|HEAD|OPTIONS)$") { set $preliminary_method_allowed 1; }
  if ($preliminary_post_allowed = 1) { set $preliminary_method_allowed 1; }
  if ($preliminary_method_allowed = 0) { return 405; }
  auth_basic "Synthetic TEST only";
  auth_basic_user_file /etc/nginx/auth/admin.htpasswd;
  root /fixture/static;
  error_page 418 = @admin_api;
  location / {
    if ($admin_api_request) { return 418; }
    try_files $uri $uri/ /index.html;
  }
  location @admin_api {
    proxy_set_header Authorization "Bearer synthetic-fixture-only";
    proxy_pass http://127.0.0.1:8081;
  }
}
server {
  listen 8081;
  server_name fixture-upstream;
  location / { return 200 "$request_method:$request_uri:$http_authorization"; }
}
'''
CADDY = br'''{
  admin off
  auto_https off
}
http://social-monitor.app:8082 {
  @non_read {
    not method GET HEAD OPTIONS
  }
  respond @non_read "Method Not Allowed" 405
  reverse_proxy 127.0.0.1:8083
}
http://admin.social-monitor.app:8082 {
  # preliminary-caddy-admin-admission-v1
  @non_read {
    not method GET HEAD OPTIONS
    not {
      method POST
      path_regexp preliminary_write `^(/preliminary-source-references|/preliminary-summary-previews|/preliminary-publication-requests|/preliminary-publication-requests/reconcile|/preliminary-publications/[0-9a-fA-F-]{36}/withdraw)$`
      header Origin https://admin.social-monitor.app
      header_regexp preliminary_json Content-Type `(?i)^application/json(?:;\s*charset=utf-8)?$`
    }
  }
  respond @non_read "Method Not Allowed" 405
  reverse_proxy 127.0.0.1:8083
}
'''
