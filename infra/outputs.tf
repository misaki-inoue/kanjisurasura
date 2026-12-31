output "site_bucket" {
  value = aws_s3_bucket.site.bucket
}

output "cloudfront_distribution_id" {
  value = aws_cloudfront_distribution.site.id
}

output "deploy_role_arn" {
  value = aws_iam_role.deploy_prod.arn
}

output "dev_site_bucket" {
  value = aws_s3_bucket.dev.bucket
}

output "dev_cloudfront_distribution_id" {
  value = aws_cloudfront_distribution.dev.id
}

output "dev_site_url" {
  value = "https://dev.kanjisurasura.com"
}

output "dev_deploy_role_arn" {
  value     = aws_iam_role.deploy_dev.arn
  sensitive = true
}
