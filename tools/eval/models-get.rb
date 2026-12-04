#!/usr/bin/env ruby
# models-get.rb <models.yaml> --ids          -> model ids in file order, one per line
# models-get.rb <models.yaml> <id>           -> shell assignments (M_*) for one model
require 'yaml'
require 'shellwords'

file, what = ARGV
abort 'usage: models-get.rb models.yaml --ids|<id>' unless file && what
y = YAML.safe_load(File.read(file))
if what == '--ids'
  puts y['models'].map { |m| m['id'] }
  exit 0
end
m = y['models'].find { |x| x['id'] == what } or abort "unknown model: #{what}"
limit = (y['mem_limit_gb'] || 128).to_f
inst = [m['instances']['default'].to_i, m['instances']['max'].to_i].min
inst = 1 if inst > 1 && 2 * m['mem_gb'].to_f > limit
ports = m['ports'].map(&:to_s)
s = m['strata'] || {}
stop = m['stop'] || {}
out = {
  'M_KIND' => m['kind'], 'M_START' => m['start'], 'M_INST' => inst,
  'M_PORTS' => ports.join(','), 'M_CTX' => m['context'], 'M_MEM' => m['mem_gb'],
  'M_HEALTH' => m['health'], 'M_STOP' => stop['method'], 'M_STOPNAME' => stop['name'].to_s,
  'M_PARALLEL' => m['parallel'].to_s,
  'M_S_BASE' => s['base'].to_s, 'M_S_NATIVE' => s['native'].to_s, 'M_S_PACK' => s['pack'].to_s,
  'M_NOTE' => m['mem_note'].to_s
}
out.each { |k, v| puts "#{k}=#{Shellwords.escape(v.to_s)}" }
