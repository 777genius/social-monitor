"""One qualified project network; no dynamic endpoints or leases enter the pin."""
import re
from contract import digest, require

SERVICE = 'social-x-collector'
RESOURCE_FIELDS = ('Name', 'Id', 'Driver', 'Scope', 'Internal', 'Attachable', 'Ingress',
                   'EnableIPv4', 'EnableIPv6', 'IPAM', 'ConfigOnly', 'ConfigFrom', 'Options', 'Labels')


def network_name(model):
    service = model['services'][SERVICE]
    attachments = service.get('networks')
    require(isinstance(attachments, dict) and set(attachments) == {'project'}
            and set(model.get('networks', {})) == {'project'}, 'x-network-model')
    name = model['networks']['project'].get('name')
    require(isinstance(name, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,254}', name),
            'x-network-name')
    return name


def capsule(value, model, networks):
    """Pure qualification entrypoint: native inspect, declared model, native networks.

    The resource's actual external/managed declaration stays in the model pin.
    Native resource configuration and static endpoint options stay in this pin.
    Docker-generated aliases, assigned addresses and endpoint IDs are ephemeral.
    """
    name = network_name(model)
    require(isinstance(networks, dict) and set(networks) == {name}, 'x-network-records')
    resource = networks[name]
    require(isinstance(resource, dict) and resource.get('Name') == name
            and isinstance(resource.get('Id'), str)
            and re.fullmatch(r'[0-9a-f]{64}', resource['Id']), 'x-network-resource')
    attached = value.get('NetworkSettings', {}).get('Networks')
    require(isinstance(attached, dict) and set(attached) == {name}, 'x-network-attachment')
    endpoint = attached[name]
    require(isinstance(endpoint, dict), 'x-network-attachment')
    ident = endpoint.get('NetworkID')
    require(ident == resource['Id'] or ident == '' and value['State']['Running'] is False
            and value['State']['Status'] in ('created', 'exited'), 'x-network-identity')
    aliases = endpoint.get('Aliases') or []
    require(isinstance(aliases, list) and all(isinstance(a, str) for a in aliases), 'x-network-aliases')
    automatic = {value['Id'], value['Id'][:12], value['Name'].lstrip('/'), SERVICE}
    static = {'aliases': sorted(set(aliases) - automatic),
              'ipam': endpoint.get('IPAMConfig') or {}, 'links': endpoint.get('Links') or [],
              'driver_options': endpoint.get('DriverOpts') or {},
              'gateway_priority': endpoint.get('GwPriority', 0)}
    return {name: {'network_id': resource['Id'], 'attachment_sha256': digest(static),
                   'resource_sha256': digest({key: resource.get(key) for key in RESOURCE_FIELDS})}}
