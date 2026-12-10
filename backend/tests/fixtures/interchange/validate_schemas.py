"""Offline validation against the unmodified, pinned authoritative NIST schemas."""
import json
import copy
import pathlib
import sys

import jsonschema
import regex
from lxml import etree

ROOT = pathlib.Path(__file__).parent / "schemas"


class LocalResolver(etree.Resolver):
    def resolve(self, url, public_id, context):
        name = url.rsplit("/", 1)[-1]
        path = ROOT / name
        if not path.is_file():
            raise ValueError(f"Unpinned schema dependency: {url}")
        return self.resolve_filename(str(path), context)


parser = etree.XMLParser(no_network=True, resolve_entities=False)
parser.resolvers.add(LocalResolver())
xsd = etree.XMLSchema(etree.parse(str(ROOT / "xccdf_1.2.xsd"), parser))
schema = json.loads((ROOT / "oscal-assessment-results-1.1.3.json").read_text(encoding="utf-8-sig"))
def unicode_pattern(validator, pattern, instance, schema):
    # OSCAL uses Unicode properties (\p{L}, \p{N}); Python's built-in re cannot evaluate them.
    if isinstance(instance, str) and not regex.search(pattern, instance):
        yield jsonschema.ValidationError(f"{instance!r} does not match {pattern!r}")


UnicodeDraft7Validator = jsonschema.validators.extend(
    jsonschema.Draft7Validator, {"pattern": unicode_pattern}
)
validator = UnicodeDraft7Validator(schema, format_checker=jsonschema.FormatChecker())
documents = json.load(sys.stdin)
for document in documents:
    xsd.assertValid(etree.fromstring(document["xccdf"].encode("utf-8"), parser))
    validator.validate(document["oscal"])
    invalid_xccdf = etree.fromstring(document["xccdf"].encode("utf-8"), parser)
    for score in invalid_xccdf.findall("{http://checklists.nist.gov/xccdf/1.2}score"):
        invalid_xccdf.remove(score)
    if xsd.validate(invalid_xccdf):
        raise AssertionError("NIST XSD incorrectly accepted a result without its required score")
    invalid_oscal = copy.deepcopy(document["oscal"])
    del invalid_oscal["assessment-results"]["results"][0]["reviewed-controls"]
    if validator.is_valid(invalid_oscal):
        raise AssertionError("OSCAL schema incorrectly accepted a result without reviewed-controls")
print(f"NIST XCCDF 1.2.1 XSD and OSCAL 1.1.3 JSON Schema: {len(documents)} document pairs valid")
