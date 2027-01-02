-- Read-only coherent catalog census; the caller must authenticate the connection,
-- pin these SQL bytes and bind the result to a trusted baseline before admission.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';
SELECT jsonb_build_object(
 'version',1,
 'server_major',current_setting('server_version_num')::integer / 10000,
 'database',current_database(),
 'database_oid',(SELECT oid::bigint FROM pg_database WHERE datname=current_database()),
 'system_identifier',(SELECT system_identifier::text FROM pg_control_system()),
 'session_user',session_user,
 'roles',(SELECT jsonb_agg(jsonb_build_object('oid',oid::bigint,'name',rolname,'login',rolcanlogin,
   'super',rolsuper,'createdb',rolcreatedb,'createrole',rolcreaterole,'inherit',rolinherit,
   'replication',rolreplication,'bypassrls',rolbypassrls,'config_present',rolconfig IS NOT NULL,'connection_limit',rolconnlimit,'valid_until',rolvaliduntil::text) ORDER BY oid)
   FROM pg_roles),
 'memberships',(SELECT COALESCE(jsonb_agg(jsonb_build_array(member::bigint,roleid::bigint,grantor::bigint,
   admin_option,inherit_option,set_option) ORDER BY member,roleid,grantor),'[]'::jsonb) FROM pg_auth_members),
 'definers',(SELECT COALESCE(jsonb_agg(jsonb_build_object('oid',p.oid::bigint,'schema',n.nspname,'name',p.proname,
   'owner',p.proowner::bigint,'args',oidvectortypes(p.proargtypes),'definition_sha256',encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex'),'body_sha256',encode(sha256(convert_to(p.prosrc,'UTF8')),'hex'),
   'config',p.proconfig,'acl',(SELECT COALESCE(jsonb_agg(jsonb_build_array(a.grantor::bigint,a.grantee::bigint,a.privilege_type,a.is_grantable)
     ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable),'[]'::jsonb)
     FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a),
   'callable_by',(SELECT COALESCE(jsonb_agg(r.oid::bigint ORDER BY r.oid),'[]'::jsonb)
     FROM pg_roles r WHERE has_function_privilege(r.oid,p.oid,'EXECUTE'))) ORDER BY p.oid),'[]'::jsonb)
   FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.prosecdef),
 'triggers',(SELECT COALESCE(jsonb_agg(jsonb_build_object('oid',t.oid::bigint,'schema',n.nspname,'table',c.relname,
   'name',t.tgname,'function',t.tgfoid::bigint,'enabled',t.tgenabled,'type',t.tgtype,'args',encode(t.tgargs,'hex'),
   'when',pg_get_expr(t.tgqual,t.tgrelid),'constraint',t.tgconstraint::bigint,'parent',t.tgparentid::bigint,
   'columns',t.tgattr::text,'definition',pg_get_triggerdef(t.oid,true)) ORDER BY t.oid),'[]'::jsonb)
   FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal),
 'receipt',(SELECT jsonb_build_object('owner',o.rolname,
   'acl',(SELECT COALESCE(jsonb_agg(jsonb_build_array(z.rolname,COALESCE(g.rolname,'PUBLIC'),a.privilege_type,a.is_grantable)
     ORDER BY z.rolname,COALESCE(g.rolname,'PUBLIC'),a.privilege_type),'[]'::jsonb) FROM aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) a JOIN pg_roles z ON z.oid=a.grantor LEFT JOIN pg_roles g ON g.oid=a.grantee),
   'relations',(SELECT COALESCE(jsonb_agg(jsonb_build_object('name',c.relname,'kind',c.relkind,'owner',r.rolname,
     'rls',c.relrowsecurity,'force',c.relforcerowsecurity,'persistence',c.relpersistence,
     'partition',c.relispartition,'replica_identity',c.relreplident,
     'policies',(SELECT COALESCE(jsonb_agg(jsonb_build_array(p.polname,p.polcmd,p.polpermissive,p.polroles,pg_get_expr(p.polqual,p.polrelid),pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY p.polname),'[]'::jsonb) FROM pg_policy p WHERE p.polrelid=c.oid),
     'columns',(SELECT jsonb_agg(jsonb_build_array(a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,
       COALESCE(pg_get_expr(d.adbin,d.adrelid),''),a.attidentity,a.attgenerated,
       (SELECT COALESCE(jsonb_agg(jsonb_build_array(z.rolname,COALESCE(g.rolname,'PUBLIC'),x.privilege_type,x.is_grantable)
        ORDER BY z.rolname,COALESCE(g.rolname,'PUBLIC'),x.privilege_type),'[]'::jsonb) FROM aclexplode(a.attacl) x JOIN pg_roles z ON z.oid=x.grantor LEFT JOIN pg_roles g ON g.oid=x.grantee)) ORDER BY a.attnum)
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
       WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
     'rules',(SELECT COALESCE(jsonb_agg(jsonb_build_array(w.rulename,pg_get_ruledef(w.oid,true)) ORDER BY w.rulename),'[]'::jsonb) FROM pg_rewrite w WHERE w.ev_class=c.oid),
     'indexes',(SELECT COALESCE(jsonb_agg(jsonb_build_array(i.relname,pg_get_indexdef(i.oid)) ORDER BY i.relname),'[]'::jsonb) FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid=c.oid),
     'constraints',(SELECT COALESCE(jsonb_agg(jsonb_build_array(k.conname,pg_get_constraintdef(k.oid,true)) ORDER BY k.conname),'[]'::jsonb)
       FROM pg_constraint k WHERE k.conrelid=c.oid),
     'acl',(SELECT COALESCE(jsonb_agg(jsonb_build_array(z.rolname,COALESCE(g.rolname,'PUBLIC'),a.privilege_type,a.is_grantable)
       ORDER BY z.rolname,COALESCE(g.rolname,'PUBLIC'),a.privilege_type),'[]'::jsonb) FROM aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a JOIN pg_roles z ON z.oid=a.grantor LEFT JOIN pg_roles g ON g.oid=a.grantee)
     ) ORDER BY c.relname),'[]'::jsonb) FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE c.relnamespace=n.oid AND c.relkind IN ('r','p','v','m','f','S')),
   'functions',(SELECT COALESCE(jsonb_agg(jsonb_build_object('name',p.proname,'args',oidvectortypes(p.proargtypes),
     'result',format_type(p.prorettype,NULL),'owner',r.rolname,'language',l.lanname,'security_definer',p.prosecdef,
     'definition_sha256',encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex'),
     'volatility',p.provolatile,'strict',p.proisstrict,'parallel',p.proparallel,'kind',p.prokind,'config',p.proconfig,
     'body_sha256',encode(sha256(convert_to(p.prosrc,'UTF8')),'hex'),
     'acl',(SELECT COALESCE(jsonb_agg(jsonb_build_array(z.rolname,COALESCE(g.rolname,'PUBLIC'),a.privilege_type,a.is_grantable)
       ORDER BY z.rolname,COALESCE(g.rolname,'PUBLIC'),a.privilege_type),'[]'::jsonb) FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a JOIN pg_roles z ON z.oid=a.grantor LEFT JOIN pg_roles g ON g.oid=a.grantee)
     ) ORDER BY p.proname,oidvectortypes(p.proargtypes)),'[]'::jsonb)
     FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_language l ON l.oid=p.prolang WHERE p.pronamespace=n.oid))
   FROM pg_namespace n JOIN pg_roles o ON o.oid=n.nspowner WHERE n.nspname='social_monitor_oauth_receipt')
)::text;
COMMIT;
