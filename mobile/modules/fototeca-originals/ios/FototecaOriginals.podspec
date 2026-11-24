Pod::Spec.new do |s|
  s.name           = 'FototecaOriginals'
  s.version        = '0.1.0'
  s.summary        = 'Byte-exact original resources from the iOS photo library.'
  s.homepage       = 'https://github.com/BarretoDiego/fototeca'
  s.license        = 'AGPL-3.0-or-later'
  s.author         = 'Diego Barreto'
  s.source         = { :git => 'https://github.com/BarretoDiego/fototeca.git' }
  s.platform       = :ios, '16.4'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.framework = 'Photos'
  s.source_files   = '*.swift'
end
